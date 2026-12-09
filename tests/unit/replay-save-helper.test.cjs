const assert = require('node:assert/strict');
const { test } = require('node:test');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadSource = require('../helpers/load-source.cjs');
const native = loadSource('src/Runtime/sessions/sessionFailure.ts');
const keys = loadSource('src/Runtime/sessions/sessionRegistryKey.ts');

// Simulate the helper protocol and bounded concurrent broker reads. The Rust
// tests separately exercise actual worker deadlines and OS lock ownership.
const fakeHelper = async () => {
  const assert = require('node:assert/strict');
  const fs = require('node:fs');
  const [lockPath, encoded] = process.argv.slice(1);
  const rows = JSON.parse(encoded);
  const input = process.stdin[Symbol.asyncIterator]();
  let buffer = Buffer.alloc(0);
  async function read(length) {
    while (buffer.length < length) {
      const item = await input.next();
      if (item.done) throw Error('unexpected EOF');
      buffer = Buffer.concat([buffer, item.value]);
    }
    const result = buffer.subarray(0, length);
    buffer = buffer.subarray(length);
    return result;
  }
  let op = (await read(1))[0];
  if (op === 75) {
    const header = await read(12);
    const count = header.readUInt32LE(0), cutoff = Number(header.readBigUInt64LE(4));
    assert.equal(count, rows.length, 'only requested sessions may be read');
    const data = await read(count * 40);
    const identities = rows.map((_, index) => ({
      sessionId: data.toString('ascii', index * 40, index * 40 + 36),
      pid: data.readUInt32LE(index * 40 + 36),
    }));
    assert.deepEqual(identities, rows.map(row => row.identity));
    const replies = await Promise.all(rows.map(async row => {
      const remaining = Math.max(0, cutoff - Date.now());
      const delay = row.delay ?? 0;
      if (delay) await new Promise(resolve => setTimeout(resolve, Math.min(delay, remaining)));
      const error = delay >= remaining ? 'session key transfer timed out' : row.error;
      const response = error ? Buffer.concat([Buffer.from([1]), Buffer.from(error)]) :
        Buffer.concat([Buffer.from([0]), Buffer.from(row.key, 'hex')]);
      const length = Buffer.alloc(4); length.writeUInt32LE(response.length);
      return Buffer.concat([length, response]);
    }));
    // Fragment the first length and coalesce the remaining replies.
    const combined = Buffer.concat(replies);
    process.stdout.write(combined.subarray(0, 2));
    process.stdout.write(combined.subarray(2));
    op = (await read(1))[0];
  }
  assert.equal(op, 76);
  process.stdout.write('locked\n');
  for (;;) {
    const item = await input.next();
    if (item.done) break;
    buffer = Buffer.concat([buffer, item.value]);
  }
  const command = buffer.toString();
  if (command === 'D') fs.rmSync(lockPath.slice(0, -5), { force: true });
  else if (command.startsWith('R')) fs.renameSync(command.slice(1), lockPath.slice(0, -5));
  else throw Error('missing commit command');
  process.stdout.write('committed\n');
};

function fixture(rows) {
  const launches = [];
  const fakeNative = { ...native, spawnNativeHost: (_file, args) => {
    assert.equal(args[0], '--save-session-registry');
    launches.push(args);
    return spawn(process.execPath, ['-e', `(${fakeHelper})().catch(() => process.exitCode = 1)`, args[1], JSON.stringify(rows)],
      { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
  } };
  const { ReplaySaveHelper } = loadSource('src/Runtime/sessions/replaySaveHelper.ts', {
    './sessionRegistryKey': keys, './sessionFailure': fakeNative,
  });
  return { launches, fakeNative, ReplaySaveHelper };
}

test('one helper returns separate keys and stays alive for the lock and commit handshake', async t => {
  const identity = pid => ({ sessionId: randomUUID(), pid });
  const rows = [{ identity: identity(2), key: '02'.repeat(32) }, { identity: identity(3), key: '03'.repeat(32) },
    { identity: identity(1), error: 'session key pipe belongs to a different user' }];
  const { launches, ReplaySaveHelper } = fixture(rows);
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'replay-helper-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const file = path.join(directory, 'registry.json');
  fs.writeFileSync(file, 'previous');
  const helper = new ReplaySaveHelper('helper', file + '.lock', Date.now() + 5000);
  t.after(() => helper.dispose());
  const [a, b, rejected] = await helper.readKeys(rows.map(row => row.identity), Date.now() + 2000);
  assert.equal(a.status, 'fulfilled'); assert.deepEqual(a.value, Buffer.alloc(32, 2));
  assert.equal(b.status, 'fulfilled'); assert.deepEqual(b.value, Buffer.alloc(32, 3));
  a.value.fill(0); b.value.fill(0);
  assert.equal(rejected.status, 'rejected'); assert.ok(rejected.reason instanceof keys.SessionForeignUserError);
  const child = await helper.forLock(), chunks = [];
  const closed = once(child, 'close');
  child.stdout.on('data', chunk => { chunks.push(chunk); if (Buffer.concat(chunks).toString() === 'locked\n') child.stdin.end('D'); });
  child.stdout.resume(); child.stdin.write('L');
  assert.deepEqual(await closed, [0, null]);
  assert.equal(Buffer.concat(chunks).toString(), 'locked\ncommitted\n');
  assert.equal(fs.existsSync(file), false);
  assert.equal(launches.length, 1);
});

for (const mixed of [false, true]) test(`registry commits requested healthy replay with one helper (slow brokers=${mixed})`, { timeout: 10000 }, async t => {
  const { session } = require('../helpers/persistent-session.cjs');
  const { registryKeys } = require('../helpers/registry-keys.cjs');
  const { REPLAY_SAVE_BUDGET_MS } = loadSource('src/Runtime/sessions/replayLifecycle.ts');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'combined-replay-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'registry.json'), memory = registryKeys();
  const healthy = session(), slow = Array.from({ length: 3 }, () => session()), opaque = session();
  const previous = [...slow, healthy, opaque];
  memory.seed(file, { sessions: previous });
  const original = JSON.parse(fs.readFileSync(file, 'utf8')).sessions;
  const requested = mixed ? [...slow, healthy] : [healthy];
  const rows = requested.map(entry => {
    const { sessionId, pid } = entry.terminal.runtime;
    return { identity: { sessionId, pid }, key: memory.runtimes.get(`${sessionId}:${pid}`).key.toString('hex'),
      delay: entry === healthy ? 0 : 3000 };
  });
  const { launches, fakeNative, ReplaySaveHelper } = fixture(rows);
  const { PersistentSessionRegistry } = loadSource('src/Runtime/sessions/persistentSessionRegistry.ts', {
    './sessionFailure': fakeNative, './sessionRegistryKey': keys, './replaySaveHelper': { ReplaySaveHelper },
  });
  const errors = [];
  const registry = new PersistentSessionRegistry(file, () => { throw Error('standalone key reader must not run'); },
    message => errors.push(message), 'helper', undefined, true);
  t.after(() => registry.dispose());
  await registry.prepare();
  for (const entry of requested) entry.terminal.ui.replay.lines = ['new output'];
  const deadline = Date.now() + REPLAY_SAVE_BUDGET_MS;
  const saved = await registry.save(requested, Object.assign(() => Date.now() < deadline, { deadline }));
  assert.equal(saved, !mixed, 'partial saves must report the unavailable keys');
  assert.ok(Date.now() < deadline, 'successful rows must commit within the lifecycle budget');
  assert.equal(launches.length, 1);
  const after = JSON.parse(fs.readFileSync(file, 'utf8')).sessions;
  const byId = (rows, id) => rows.find(row => row.sessionId === id);
  for (const entry of [...slow, opaque]) {
    const id = entry.terminal.runtime.sessionId;
    assert.deepEqual(byId(after, id), byId(original, id), 'failed or unrequested ciphertext must be unchanged');
  }
  const decoded = memory.read(file).sessions.find(entry => entry.terminal.runtime.sessionId === healthy.terminal.runtime.sessionId);
  assert.deepEqual(decoded.terminal.ui.replay.lines, ['new output']);
  assert.equal(errors.length > 0, mixed);
});
