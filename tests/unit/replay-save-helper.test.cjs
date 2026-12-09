const assert = require('node:assert/strict');
const { test } = require('node:test');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { randomUUID } = require('node:crypto');
const loadSource = require('../helpers/load-source.cjs');
const native = loadSource('src/Runtime/sessions/sessionFailure.ts');
const keys = loadSource('src/Runtime/sessions/sessionRegistryKey.ts');

const fakeHelper = `
  let data = Buffer.alloc(0), locked = false;
  process.stdin.on('data', chunk => {
    data = Buffer.concat([data, chunk]);
    while (!locked && data.length) {
      if (data[0] === 76) { data = data.subarray(1); locked = true; process.stdout.write('locked\\n'); break; }
      if (data[0] !== 75) process.exit(9);
      if (data.length < 41) break;
      const pid = data.readUInt32LE(37); data = data.subarray(41);
      const response = pid === 1 ? Buffer.concat([Buffer.from([1]), Buffer.from('session key pipe belongs to a different user')]) : Buffer.concat([Buffer.from([0]), Buffer.alloc(32, pid & 255)]);
      const header = Buffer.alloc(4); header.writeUInt32LE(response.length);
      process.stdout.write(header.subarray(0, 2)); process.stdout.write(header.subarray(2)); process.stdout.write(response);
    }
  });
  process.stdin.on('end', () => { if (locked && data.toString() === 'D') process.stdout.write('committed\\n'); });
`;

test('one helper returns separate keys and stays alive for the lock and commit handshake', async t => {
  let launches = 0;
  const { ReplaySaveHelper } = loadSource('src/Runtime/sessions/replaySaveHelper.ts', {
    './sessionRegistryKey': keys,
    './sessionFailure': { ...native, spawnNativeHost: () => { launches++; return spawn(process.execPath, ['-e', fakeHelper], { stdio: ['pipe', 'pipe', 'ignore'] }); } },
  });
  const helper = new ReplaySaveHelper('helper', 'file.lock', Date.now() + 5000);
  t.after(() => helper.dispose());
  const identity = pid => ({ sessionId: randomUUID(), pid });
  const [a, b] = await Promise.all([helper.readKey(identity(2)), helper.readKey(identity(3))]);
  assert.deepEqual(a, Buffer.alloc(32, 2)); assert.deepEqual(b, Buffer.alloc(32, 3));
  a.fill(0); b.fill(0);
  await assert.rejects(helper.readKey(identity(1)), error => error instanceof keys.SessionForeignUserError);
  const child = await helper.forLock(), chunks = [];
  const closed = once(child, 'close');
  child.stdout.on('data', chunk => { chunks.push(chunk); if (Buffer.concat(chunks).toString() === 'locked\n') child.stdin.end('D'); });
  child.stdout.resume(); child.stdin.write('L');
  assert.deepEqual(await closed, [0, null]);
  assert.equal(Buffer.concat(chunks).toString(), 'locked\ncommitted\n');
  assert.equal(launches, 1);
});
