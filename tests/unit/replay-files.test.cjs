const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { test } = require('node:test');
const loadSource = require('../helpers/load-source.cjs');
const { session, trackReplayCreation } = require('../helpers/persistent-session.cjs');
const { registryKeys } = require('../helpers/registry-keys.cjs');

function fixture(t, mocks = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'r-console-replay-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const file = path.join(directory, 'persistent-sessions-v4.json');
  const memory = new Map(), errors = [], keys = registryKeys(), copies = [];
  const broker = {
    save: async (identity, scope, record) => { memory.set(identity.sessionId, { scope, record }); },
    load: async scope => ({ complete: true, records: [...memory.values()].filter(row => row.scope === scope).map(row => row.record) }),
  };
  const { PersistentSessionStorage } = loadSource('src/Runtime/sessions/persistentSessionRegistry.ts', mocks);
  const create = (readKey = async identity => { const key = await keys.readKey(identity); copies.push(key); return key; }, target = file, useKeyHelper = false) => {
    const store = new PersistentSessionStorage(target, readKey, message => errors.push(message), undefined, broker, undefined, useKeyHelper);
    t.after(() => store.dispose());
    return store;
  };
  const register = async (store, entries) => {
    const created = trackReplayCreation(t, store);
    for (const entry of entries) await store.registerRuntime(entry.terminal.runtime, entry.terminal.options);
    await created();
  };
  const restore = async (store, id) => store.restoreReplay((await store.discover()).find(row => row.terminal.runtime.sessionId === id));
  return { directory, file, create, register, restore, keys, copies, memory, errors };
}

test('Windows looks up the live address on each attach, retry and detached shutdown after discovery', async t => {
  const { fixture: brokerFixture } = require('../helpers/broker-helper.cjs');
  const entry = session(), info = entry.terminal.runtime;
  const response = { ...info, credential: 'unexpected', replayKey: 'unexpected', other: { value: 1 } };
  const stages = [];
  let port = info.port;
  const helper = brokerFixture(({ stage, reply }) => {
    stages.push(stage);
    reply(stage === 1 ? { ...response, port: ++port } : Buffer.alloc(32, 1));
  });
  const { PersistentSessionStorage } = loadSource('src/Runtime/sessions/persistentSessionRegistry.ts',
    { './windowsRuntimeSelection': helper.runtime }, { 'process.platform': '"win32"' });
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'r-console-metadata-'));
  const registry = new PersistentSessionStorage(path.join(directory, 'sessions.json'), undefined, assert.fail, '/helper', {
    save: async () => response,
    load: async () => ({ complete: true, records: [{ terminal: { runtime: response, options: entry.terminal.options } }] }),
  });
  t.after(() => {
    registry.dispose();
    fs.rmSync(directory, { recursive: true, force: true });
  });
  await registry.registerRuntime(info, entry.terminal.options);
  const [discovered] = await registry.discover();
  assert.deepEqual(discovered.terminal.runtime, info);
  const { connection } = await registry.prepareReattachment(discovered);
  try {
    assert.deepEqual(connection.info, { ...info, port: info.port + 1 });
    const retry = await connection.retry();
    try { assert.deepEqual(retry.info, { ...info, port: info.port + 2 }); }
    finally { retry.credential.fill(0); }
  } finally { connection.credential.fill(0); connection.release(); }
  const closing = await registry.runtimeSelection('shutdown').prepare(discovered.terminal.runtime);
  try { assert.deepEqual(closing.info, { ...info, port: info.port + 3 }); }
  finally { closing.credential.fill(0); closing.release(); }
  assert.deepEqual(stages, [1, 2, 1, 2, 1, 2]);
  assert.deepEqual(helper.launches.map(item => item.args.at(-1)), ['attach', 'shutdown']);
});

for (const replay of ['valid', 'missing', 'empty', 'empty ciphertext', 'invalid', 'unavailable key', 'required failure']) {
  test(`Windows reattachment prepares one connection after inspecting replay: ${replay}`, async t => {
    const calls = [], secrets = [];
    const f = fixture(t, { './windowsRuntimeSelection': { WindowsRuntimeSelection: class {
      async prepare(identity, _signal, replayReader) {
        calls.push(false);
        if (replay === 'required failure') throw new Error('connection unavailable');
        const credential = Buffer.alloc(64, 65);
        secrets.push(credential);
        await replayReader(async () => {
          calls[0] = true;
          if (replay === 'unavailable key') throw new Error('key unavailable');
          const key = await f.keys.readKey(identity);
          secrets.push(key);
          return key;
        }, new AbortController().signal);
        return { info: entry.terminal.runtime, credential, release() {} };
      }
    } } });
    const entry = session(), writer = f.create();
    await f.register(writer, [entry]);
    assert.equal(await writer.save([entry]), true);
    const file = writer.replay.filePath(entry.terminal.runtime);
    if (replay === 'missing') fs.unlinkSync(file);
    if (replay === 'empty') fs.truncateSync(file, 0);
    if (replay === 'empty ciphertext') {
      const envelope = JSON.parse(fs.readFileSync(file, 'utf8'));
      fs.writeFileSync(file, JSON.stringify({ ...envelope, ciphertext: '' }));
    }
    if (replay === 'invalid') fs.writeFileSync(file, 'invalid JSON');
    const reader = f.create(), [discovered] = await reader.discover();
    if (replay === 'required failure') {
      await assert.rejects(reader.prepareReattachment(discovered), /connection unavailable/);
    } else {
      const prepared = await reader.prepareReattachment(discovered);
      assert.deepEqual(prepared.connection.info, entry.terminal.runtime);
      assert.deepEqual(prepared.entry.terminal.ui.replay.lines, replay === 'valid' ? entry.terminal.ui.replay.lines : []);
      assert.equal(prepared.connection.replayKey, undefined);
      prepared.connection.credential.fill(0);
    }
    const expectsKey = ['valid', 'unavailable key'].includes(replay);
    const expectsReplayError = ['empty ciphertext', 'invalid', 'unavailable key'].includes(replay);
    assert.deepEqual(calls, [expectsKey]);
    assert.deepEqual(f.errors, expectsReplayError ? ['R Console could not read saved session data.'] : []);
    assert.ok(secrets.every(secret => secret.every(byte => byte === 0)));
  });
}

test('a Windows replay key timeout reattaches with an empty view even if the caller supplied scrollback', async t => {
  const { fixture: brokerFixture } = require('../helpers/broker-helper.cjs');
  const f = fixture(t), store = f.create(), entry = session();
  entry.location = { kind: 'editor', viewColumn: 2 };
  await f.register(store, [entry]);
  assert.equal(await store.save([entry]), true);

  const keyRequested = Promise.withResolvers();
  const helper = brokerFixture(({ stage, reply }) => {
    if (stage === 1) reply(entry.terminal.runtime);
    else if (stage === 2) reply(Buffer.alloc(32, 1));
    else if (stage === 3) keyRequested.resolve(); // No replay key arrives.
  });
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 100000 });
  const attaching = store.prepareReattachment(entry, undefined, helper.selection());
  await keyRequested.promise;
  t.mock.timers.tick(15000);
  const { entry: restored, connection } = await attaching;
  try {
    assert.deepEqual(connection.info, entry.terminal.runtime);
    assert.equal(restored.runtimeOnly, true);
    assert.deepEqual(restored.terminal.ui.replay.lines, []);
    assert.equal(restored.terminalName, entry.terminalName);
    assert.deepEqual(restored.location, entry.location);
  } finally { connection.credential.fill(0); connection.release(); }
});

for (const timing of ['before helper launch', 'while helper is running']) {
  test(`disposing Windows reattachment storage ${timing} prevents use of the connection`, async t => {
    const started = Promise.withResolvers(), reply = Promise.withResolvers();
    const credential = Buffer.alloc(64, 65);
    let calls = 0;
    const f = fixture(t, { './windowsRuntimeSelection': { WindowsRuntimeSelection: class {
      async prepare() {
        calls++; started.resolve();
        return reply.promise;
      }
    } } });
    const store = f.create(), entry = session();
    await f.register(store, [entry]);
    if (timing === 'while helper is running') assert.equal(await store.save([entry]), true);
    if (timing === 'before helper launch') store.dispose();
    const pending = store.prepareReattachment(entry);
    if (timing === 'while helper is running') await started.promise;
    store.dispose();
    reply.resolve({ info: entry.terminal.runtime, credential, release() {} });
    await assert.rejects(pending, /disposed|cancelled/i);
    assert.equal(calls, timing === 'while helper is running' ? 1 : 0);
    if (calls) assert.ok(credential.every(byte => byte === 0));
  });
}

for (const race of ['save first', 'startup first', 'exit first']) {
  test(`a stalled replay open cannot block registration, saving or exit (${race})`, { timeout: 5000 }, async t => {
    const started = Promise.withResolvers(), release = Promise.withResolvers();
    let alive = true, created, attempts = 0;
    const f = fixture(t, {
      './persistentSessionRegistry': { isProcessAlive: () => alive },
      fs: { ...fs, promises: { ...fs.promises, open: async (file, flags, mode) => {
        if (flags === 'ax' && ++attempts === 1) {
          started.resolve();
          await release.promise;
        } else if (flags === 'ax' && race === 'startup first') {
          // The empty file appears between the save's ENOENT and exclusive creation.
          release.resolve();
          await created();
        }
        return fs.promises.open(file, flags, mode);
      } } },
    });
    const store = f.create(), entry = session(), file = store.replay.filePath(entry.terminal.runtime);
    created = trackReplayCreation(t, store);
    const registration = store.registerRuntime(entry.terminal.runtime, entry.terminal.options);
    try {
      await started.promise;
      await registration;
      assert.equal(fs.existsSync(file), false);
      if (race === 'exit first') {
        alive = false;
        await store.removeEndedSession(entry);
      } else {
        assert.equal(await store.save([entry]), true);
      }
    } finally {
      release.resolve();
      await created();
    }
    if (alive) {
      const restored = await f.restore(f.create(), entry.terminal.runtime.sessionId);
      assert.deepEqual(restored.terminal.ui.replay, entry.terminal.ui.replay);
    } else assert.equal(fs.existsSync(file), false, 'late creation cannot leave an orphan after Close');
    assert.deepEqual(f.errors, []);
  });
}

test('a stalled retry leaves reattachment and the next save usable after the detach deadline', { timeout: 3000 }, async t => {
  const stalled = Promise.withResolvers(), release = Promise.withResolvers(), finished = Promise.withResolvers();
  let attempts = 0;
  const f = fixture(t, { fs: { ...fs, promises: { ...fs.promises, open: async (file, flags, mode) => {
    if (flags === 'ax') {
      if (++attempts === 1) throw Object.assign(Error('denied'), { code: 'EACCES' });
      if (attempts === 2) {
        stalled.resolve();
        await release.promise;
        try { return await fs.promises.open(file, flags, mode); }
        finally { finished.resolve(); }
      }
    }
    return fs.promises.open(file, flags, mode);
  } } } });
  const store = f.create(), entry = session(), id = entry.terminal.runtime.sessionId;
  await f.register(store, [entry]);
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
  const { ReplayLifecycle, DEACTIVATION_BUDGET_MS } = loadSource('src/Runtime/sessions/replayLifecycle.ts');
  const lifecycle = new ReplayLifecycle(() => true, () => f.errors.push('lifecycle timeout'));
  lifecycle.capture(entry);
  const flushing = lifecycle.flush((records, check) => store.save(records, check));
  await stalled.promise;
  t.mock.timers.tick(DEACTIVATION_BUDGET_MS);
  try {
    await flushing;
    const restored = await f.restore(store, id);
    assert.deepEqual(f.errors, ['lifecycle timeout']);
    assert.equal(restored.runtimeOnly, true);
    assert.deepEqual(restored.terminal.ui.replay.lines, []);
    entry.terminal.ui.replay.lines = ['later output'];
    assert.equal(await store.save([entry]), true);
  } finally { release.resolve(); await finished.promise; }
  assert.deepEqual((await f.restore(store, id)).terminal.ui.replay.lines, ['later output']);
});

for (const stillBlocked of [false, true]) {
  test(`the next lifecycle save retries failed startup creation (still blocked=${stillBlocked})`, async t => {
    let attempts = 0;
    const f = fixture(t, { fs: { ...fs, promises: { ...fs.promises, open: async (file, flags, mode) => {
      if (flags === 'ax' && (++attempts === 1 || stillBlocked)) {
        throw Object.assign(Error('private path'), { code: 'EACCES' });
      }
      return fs.promises.open(file, flags, mode);
    } } } });
    const store = f.create(), entry = session();
    await f.register(store, [entry]);
    assert.deepEqual(f.errors, []);
    assert.equal(await store.save([entry]), !stillBlocked);
    assert.equal(attempts, 2);
    const restored = await f.restore(f.create(), entry.terminal.runtime.sessionId);
    assert.deepEqual(restored.terminal.runtime, entry.terminal.runtime);
    assert.deepEqual(restored.terminal.ui.replay.lines, stillBlocked ? [] : entry.terminal.ui.replay.lines);
    if (stillBlocked) {
      assert.equal(restored.runtimeOnly, true);
      assert.equal(restored.terminal.ui.promptReady, false);
      assert.match(f.errors.join(' '), /EACCES/);
      assert.doesNotMatch(f.errors.join(' '), /private path/);
    } else assert.deepEqual(f.errors, []);
  });
}

test('successful registration creates replay storage even when connection lookup fails', async t => {
  const f = fixture(t), store = f.create(), entry = session();
  const created = trackReplayCreation(t, store);
  let saves = 0;
  store.reconnectStore.save = async (_identity, _scope, _record, registered) => {
    saves++; registered(); throw new Error('connection lookup failed');
  };
  await assert.rejects(store.registerRuntime(entry.terminal.runtime, entry.terminal.options));
  await created();
  assert.equal(fs.statSync(store.replay.filePath(entry.terminal.runtime)).size, 0);
  await store.registerRuntime(entry.terminal.runtime, entry.terminal.options);
  assert.equal(saves, 1, 'a later attempt must not register again');
});

test('one private hashed file is created empty and reused for saving, clearing and saving again', async t => {
  const f = fixture(t), entry = session(), store = f.create();
  await f.register(store, [entry]);
  const file = store.replay.filePath(entry.terminal.runtime), initial = fs.statSync(file);
  assert.equal(initial.size, 0);
  assert.equal(f.copies.length, 0, 'creation does not retrieve keys');
  const scope = createHash('sha256').update(path.resolve(f.file).replace(/-v\d+(?=\.json$)/, '')).digest('hex');
  const hash = createHash('sha256').update(`${scope}:${entry.terminal.runtime.sessionId}`).digest('hex');
  assert.equal(path.basename(file), `${process.pid}-${hash}.replay`);
  if (process.platform !== 'win32') assert.equal(initial.mode & 0o777, 0o600);
  entry.terminal.ui.inputText = 'UNSUBMITTED'; entry.terminal.ui.inputCursorPosition = 3;
  assert.equal(await store.save([entry]), true);
  const encrypted = fs.readFileSync(file, 'utf8');
  assert.doesNotMatch(encrypted, new RegExp(entry.terminal.runtime.sessionId));
  assert.ok(!encrypted.includes('R> x <- 42') && !encrypted.includes('UNSUBMITTED'));
  assert.deepEqual(fs.readdirSync(f.directory), [path.basename(file)], 'no shared registry, lock or temporary file');
  const reader = f.create(), restored = await f.restore(reader, entry.terminal.runtime.sessionId);
  assert.deepEqual(restored.terminal.ui.replay, entry.terminal.ui.replay);
  assert.equal(restored.terminal.ui.inputText, undefined);
  await reader.clearReplay(restored);
  assert.equal(fs.statSync(file).size, 0);
  assert.equal(fs.statSync(file).ino, initial.ino, 'clearing preserves the original file');
  restored.terminal.ui.replay.lines = ['short'];
  assert.equal(await reader.save([restored]), true);
  assert.equal(fs.statSync(file).ino, initial.ino, 'saving writes into the existing file');
  assert.deepEqual((await f.restore(f.create(), entry.terminal.runtime.sessionId)).terminal.ui.replay.lines, ['short']);
  assert.ok(f.copies.every(key => key.equals(Buffer.alloc(32))), 'operation key copies are erased');
});

for (const damaged of ['missing', 'empty', 'partial', 'tag', 'key', 'directory', 'oversized']) {
  test(`unavailable replay (${damaged}) leaves runtime discovery and attachment data usable`, async t => {
    const f = fixture(t), entry = session(), writer = f.create();
    await f.register(writer, [entry]); await writer.save([entry]);
    const file = writer.replay.filePath(entry.terminal.runtime);
    if (damaged === 'missing' || damaged === 'directory') fs.unlinkSync(file);
    if (damaged === 'directory') fs.mkdirSync(file);
    if (damaged === 'empty') fs.truncateSync(file, 0);
    if (damaged === 'partial') fs.truncateSync(file, 20);
    if (damaged === 'oversized') fs.truncateSync(file, 64 * 1024 * 1024 + 1);
    if (damaged === 'tag') {
      const data = JSON.parse(fs.readFileSync(file)); data.tag = Buffer.alloc(16).toString('base64');
      fs.writeFileSync(file, JSON.stringify(data));
    }
    f.errors.length = 0;
    const reader = f.create(damaged === 'key' ? async () => { throw Error('unavailable'); } : undefined);
    const restored = await f.restore(reader, entry.terminal.runtime.sessionId);
    assert.equal(restored.runtimeOnly, true);
    assert.deepEqual(restored.terminal.runtime, entry.terminal.runtime);
    assert.deepEqual(restored.terminal.ui.replay.lines, []);
    assert.equal(restored.terminal.ui.promptReady, false, 'wait for the live R prompt');
    assert.equal(f.errors.length > 0, !['missing', 'empty'].includes(damaged));
    if (!['missing', 'directory'].includes(damaged)) {
      const before = fs.readFileSync(file);
      assert.deepEqual(fs.readFileSync(file), before, 'reading alone does not consume a replay');
      await reader.clearReplay(restored);
      assert.equal(fs.statSync(file).size, 0);
    }
  });
}

test('healthy replay is written before another key finishes, and failed saving clears old content', async t => {
  const f = fixture(t), slow = session(), fast = session(), writer = f.create();
  await f.register(writer, [slow, fast]); await writer.save([slow, fast]);
  let release, delivered;
  const waiting = new Promise(resolve => { delivered = resolve; });
  const store = f.create(identity => identity.sessionId === slow.terminal.runtime.sessionId
    ? new Promise(resolve => { release = resolve; }) : f.keys.readKey(identity).then(key => { delivered(); return key; }));
  await store.discover();
  fast.terminal.ui.replay.lines = ['fresh'];
  const deadline = Date.now() + 500;
  const saving = store.save([slow, fast], Object.assign(() => Date.now() < deadline, { deadline }));
  await waiting;
  const fastFile = store.replay.filePath(fast.terminal.runtime);
  let restored;
  while (Date.now() < deadline) {
    restored = await f.restore(f.create(), fast.terminal.runtime.sessionId);
    if (restored.terminal.ui.replay.lines[0] === 'fresh') break;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  assert.equal(restored.terminal.ui.replay.lines[0], 'fresh');
  assert.equal(await saving, false);
  assert.equal(fs.statSync(store.replay.filePath(slow.terminal.runtime)).size, 0);
  assert.ok(fs.statSync(fastFile).size > 0);
  const lateKey = await f.keys.readKey(slow.terminal.runtime); release(lateKey);
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(lateKey.equals(Buffer.alloc(32)));
});

test('reattachment discards an unfinished save before reading and clearing replay', async t => {
  const f = fixture(t), entry = session();
  let release, began;
  const started = new Promise(resolve => { began = resolve; });
  const store = f.create(() => new Promise(resolve => { release = resolve; began(); }));
  await f.register(store, [entry]);
  const saving = store.save([entry]);
  await started;
  const restored = await f.restore(store, entry.terminal.runtime.sessionId);
  assert.equal(restored.runtimeOnly, true);
  assert.equal(await saving, false);
  await store.clearReplay(restored);
  const late = Buffer.alloc(32, 7); release(late);
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(late.equals(Buffer.alloc(32)));
  assert.equal(fs.statSync(store.replay.filePath(entry.terminal.runtime)).size, 0);
});

test('disk-full writes leave an empty file and do not affect discovery or a later lifecycle save', async t => {
  let full = true;
  const f = fixture(t, { fs: { ...fs, promises: { ...fs.promises, open: async (...args) => {
    const handle = await fs.promises.open(...args), write = handle.writeFile.bind(handle);
    handle.writeFile = async (...values) => {
      if (full) { await write('incomplete'); throw Object.assign(Error('full'), { code: 'ENOSPC' }); }
      return write(...values);
    };
    return handle;
  } } } });
  const entry = session(), store = f.create();
  await f.register(store, [entry]);
  assert.equal(await store.save([entry]), false);
  const file = store.replay.filePath(entry.terminal.runtime);
  assert.equal(fs.statSync(file).size, 0);
  assert.match(f.errors.join('\n'), /ENOSPC/);
  assert.equal((await f.restore(f.create(), entry.terminal.runtime.sessionId)).runtimeOnly, true);
  full = false;
  assert.equal(await store.save([entry]), true);
});

test('clearing errors are reported without removing runtime connection information', async t => {
  let blocked = false;
  const f = fixture(t, { fs: { ...fs, promises: { ...fs.promises, open: async (...args) => {
    const handle = await fs.promises.open(...args), truncate = handle.truncate.bind(handle);
    handle.truncate = async (...values) => {
      if (blocked) throw Object.assign(Error('denied'), { code: 'EACCES' });
      return truncate(...values);
    };
    return handle;
  } } } });
  const store = f.create(), entry = session();
  await f.register(store, [entry]); await store.save([entry]); blocked = true;
  await store.clearReplay(entry);
  assert.match(f.errors.join('\n'), /EACCES/);
  assert.equal((await store.discover()).length, 1);
  assert.equal(store.hasPendingCleanup, true);
  blocked = false;
  assert.equal(await store.cleanup(true), true);
  assert.equal(fs.statSync(store.replay.filePath(entry.terminal.runtime)).size, 0);
  assert.equal(store.hasPendingCleanup, false);
});

test('orphan cleanup removes only confirmed dead runtime files without keys or helpers', async t => {
  let alive = true;
  const f = fixture(t, { './persistentSessionRegistry': { isProcessAlive: pid => pid === 4242 ? alive : true } }), store = f.create();
  const dead = session({ pid: 4242 }), living = session();
  await f.register(store, [dead, living]);
  const unrelated = path.join(f.directory, 'unrelated.replay'); fs.writeFileSync(unrelated, 'keep');
  alive = false;
  assert.equal(await store.cleanup(), true);
  assert.equal(fs.existsSync(store.replay.filePath(dead.terminal.runtime)), false);
  assert.equal(fs.existsSync(store.replay.filePath(living.terminal.runtime)), true);
  assert.equal(fs.readFileSync(unrelated, 'utf8'), 'keep');
  assert.equal(f.copies.length, 0);
});

test('confirmed exit deletes only the selected replay without enumerating the directory', async t => {
  const ended = new Set();
  const f = fixture(t, {
    './persistentSessionRegistry': { isProcessAlive: pid => !ended.has(pid) },
    fs: { ...fs, promises: { ...fs.promises, readdir: () => assert.fail('scanned all replay files') } },
  });
  const store = f.create(), a = session({ pid: 4242 }), b = session({ pid: 4243 });
  await f.register(store, [a, b]);
  const fileA = store.replay.filePath(a.terminal.runtime), fileB = store.replay.filePath(b.terminal.runtime);
  await store.removeEndedSession(a);
  assert.ok(fs.existsSync(fileA));
  ended.add(4242); ended.add(4243);
  await store.removeEndedSession(a);
  assert.equal(fs.existsSync(fileA), false);
  assert.ok(fs.existsSync(fileB));
  assert.deepEqual(f.errors, []);
});

test('runtime and workspace binding reject replay copied to another identity or scope', async t => {
  const f = fixture(t), a = session(), b = session(), writer = f.create(async () => Buffer.alloc(32, 7));
  await f.register(writer, [a, b]); await writer.save([a]);
  const bytes = fs.readFileSync(writer.replay.filePath(a.terminal.runtime));
  fs.writeFileSync(writer.replay.filePath(b.terminal.runtime), bytes);
  assert.equal((await f.restore(writer, b.terminal.runtime.sessionId)).runtimeOnly, true);
  const other = f.create(async () => Buffer.alloc(32, 7), path.join(f.directory, 'other', 'persistent-sessions-v4.json'));
  await f.register(other, [a]); fs.writeFileSync(other.replay.filePath(a.terminal.runtime), bytes);
  assert.equal((await f.restore(other, a.terminal.runtime.sessionId)).runtimeOnly, true);
});

test('old shared replay is never a fallback and save never modifies unrelated runtimes', async t => {
  const f = fixture(t), a = session(), b = session(), writer = f.create();
  await f.register(writer, [a, b]); await writer.save([b]);
  f.keys.seed(f.file, { sessions: [a] });
  const old = fs.readFileSync(f.file), untouched = fs.readFileSync(writer.replay.filePath(b.terminal.runtime));
  const reader = f.create();
  assert.equal((await f.restore(reader, a.terminal.runtime.sessionId)).runtimeOnly, true);
  await reader.save([a]);
  assert.deepEqual(fs.readFileSync(f.file), old);
  assert.deepEqual(fs.readFileSync(writer.replay.filePath(b.terminal.runtime)), untouched);
});

test('invalid identities and credentials cannot enter replay storage; discovery still owns reconnection', async t => {
  const f = fixture(t), entry = session(), store = f.create();
  await f.register(store, [entry]);
  assert.equal(await store.save([entry, entry]), false);
  assert.equal(await store.save([session({ authToken: 'a'.repeat(64) })]), false);
  assert.equal(await store.save([session()]), false, 'saving cannot register new runtimes');
  assert.equal(await store.save(Array.from({ length: 257 }, () => session())), false);
  assert.equal(f.copies.length, 0);
  assert.equal(await store.save([entry]), true);
  f.memory.clear();
  assert.deepEqual(await f.create().discover(), [], 'replay alone cannot reconnect a runtime');
});

for (const reason of ['unregistered', 'duplicate', 'invalid']) test(`a ${reason} replay cannot prevent a peer from saving`, async t => {
  const f = fixture(t), store = f.create(), a = session(), b = session();
  await f.register(store, reason === 'unregistered' ? [b] : [a, b]);
  if (reason === 'invalid') a.terminal.runtime.authToken = 'a'.repeat(64);
  const records = reason === 'duplicate' ? [a, b, a] : [a, b];
  assert.equal(await store.save(records), false);
  assert.equal(f.copies.length, 1);
  assert.deepEqual((await f.restore(store, b.terminal.runtime.sessionId)).terminal.ui, b.terminal.ui);
});

test('cancelling a write in progress clears partial content before reattachment can read it', async t => {
  let release, started;
  const began = new Promise(resolve => { started = resolve; });
  const gate = new Promise(resolve => { release = resolve; });
  const f = fixture(t, { fs: { ...fs, promises: { ...fs.promises, open: async (...args) => {
    const handle = await fs.promises.open(...args), write = handle.writeFile.bind(handle);
    handle.writeFile = async (...values) => { await write('partial'); started(); await gate; return write(...values); };
    return handle;
  } } } });
  const store = f.create(), entry = session();
  await f.register(store, [entry]);
  const saving = store.save([entry]); await began;
  const clearing = store.clearReplay(entry);
  release(); await clearing;
  assert.equal(await saving, false);
  assert.equal(fs.statSync(store.replay.filePath(entry.terminal.runtime)).size, 0);
  assert.equal((await f.restore(store, entry.terminal.runtime.sessionId)).runtimeOnly, true);
});

for (const replacement of [false, true]) test(`confirmed Close aborts an active replay write without a save error (queued replacement=${replacement})`, async t => {
  const started = Promise.withResolvers(), resume = Promise.withResolvers();
  const first = session(), peer = session();
  let closingFile, writes = 0;
  const f = fixture(t, { fs: { ...fs, promises: { ...fs.promises, open: async (file, ...args) => {
    const handle = await fs.promises.open(file, ...args);
    if (file === closingFile) {
      const write = handle.writeFile.bind(handle);
      handle.writeFile = async (bytes, options) => {
        writes++;
        await write('partial');
        started.resolve(options.signal);
        await resume.promise;
        return write(bytes, options);
      };
    }
    return handle;
  } } } });
  const store = f.create();
  await f.register(store, [first, peer]);
  closingFile = store.replay.filePath(first.terminal.runtime);
  const active = store.save([first, peer]);
  const signal = await started.promise;
  const queued = replacement ? store.save([first]) : Promise.resolve(true);
  const release = store.beginClose(first);
  assert.ok(signal.aborted);
  assert.ok(await store.save([first]));
  // Even when shutdown fails before file I/O unwinds, retired saves stay cancelled.
  release();
  resume.resolve();
  assert.deepEqual(await Promise.all([active, queued]), [true, true]);
  assert.equal(writes, 1);
  assert.equal(fs.statSync(closingFile).size, 0);
  assert.deepEqual(f.errors, []);
  assert.deepEqual((await f.restore(store, peer.terminal.runtime.sessionId)).terminal.ui.replay, peer.terminal.ui.replay);
});

test('failed runtime registration creates no replay file', async t => {
  const f = fixture(t), store = f.create(), entry = session();
  store.reconnectStore.save = async () => { throw Error('registration failed'); };
  await assert.rejects(store.registerRuntime(entry.terminal.runtime, entry.terminal.options));
  assert.deepEqual(fs.readdirSync(f.directory), []);
  assert.equal(f.copies.length, 0);
});

test('confirmed Close cancels only the selected pending key and preserves the previous replay', async t => {
  const f = fixture(t), first = session(), peer = session(), writer = f.create();
  await f.register(writer, [first, peer]);
  assert.equal(await writer.save([first, peer]), true);
  const file = writer.replay.filePath(first.terminal.runtime);
  const before = fs.readFileSync(file);
  const key = Promise.withResolvers(), started = Promise.withResolvers();
  const store = f.create(identity => {
    if (identity.sessionId !== first.terminal.runtime.sessionId) return f.keys.readKey(identity);
    started.resolve();
    return key.promise;
  });
  await store.discover();
  peer.terminal.ui.replay.lines = ['peer saved'];
  const pending = store.save([first, peer]);
  await started.promise;
  const endClose = store.beginClose(first);
  const late = Buffer.alloc(32, 9);
  key.resolve(late);
  assert.equal(await pending, true);
  await store.clearReplay(first);
  assert.deepEqual(fs.readFileSync(file), before);
  assert.ok(late.every(byte => byte === 0));
  endClose();
  assert.deepEqual((await f.restore(f.create(), peer.terminal.runtime.sessionId)).terminal.ui.replay.lines, ['peer saved']);
  assert.deepEqual(fs.readFileSync(file), before);
});

test('confirmed Close removes already flushed items before replay helper dispatch', async () => {
  const { ReplayLifecycle } = loadSource('src/Runtime/sessions/replayLifecycle.ts');
  const lifecycle = new ReplayLifecycle(() => true, () => assert.fail('unexpected replay failure'));
  const first = session(), second = session();
  lifecycle.capture(first); lifecycle.capture(second);
  let saved;
  const flush = lifecycle.flush(async entries => { saved = entries; return true; });
  lifecycle.cancelSave(first.terminal.runtime.sessionId);
  await flush;
  assert.deepEqual(saved.map(item => item.terminal.runtime.sessionId), [second.terminal.runtime.sessionId]);
});

test('confirmed Close interrupts replay restoration at the key broker and releases the file for cleanup', async t => {
  let alive = true;
  const f = fixture(t, { './persistentSessionRegistry': { isProcessAlive: () => alive } });
  const first = session(), writer = f.create();
  await f.register(writer, [first]);
  await writer.save([first]);
  const started = Promise.withResolvers();
  const reader = f.create((_identity, signal) => {
    started.resolve(signal);
    return new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
  });
  await reader.discover();
  const restoring = assert.rejects(reader.restoreReplay(first), { name: 'AbortError' });
  const signal = await started.promise;
  const release = reader.beginClose(first);
  assert.equal(signal.aborted, true);
  alive = false;
  await Promise.all([restoring, reader.removeEndedSession(first)]);
  assert.equal(fs.existsSync(reader.replay.filePath(first.terminal.runtime)), false);
  release();
  assert.deepEqual(f.errors, []);
});

for (const cancellation of ['Close', 'completed Close', 'attachment abort', 'storage disposal']) {
  test(`replay restoration stops before decryption after ${cancellation} during its yield`, async t => {
    const f = fixture(t), first = session(), peer = session(), writer = f.create();
    await f.register(writer, [first, peer]);
    assert.equal(await writer.save([first, peer]), true);
    const file = writer.replay.filePath(first.terminal.runtime), before = fs.readFileSync(file);
    const controller = new AbortController();
    let suppliedKey, release, cancel = true;
    const reader = f.create(async identity => {
      const key = await f.keys.readKey(identity);
      if (cancel && identity.sessionId === first.terminal.runtime.sessionId) {
        suppliedKey = key;
        setImmediate(() => {
          if (cancellation === 'attachment abort') controller.abort();
          else if (cancellation === 'storage disposal') reader.dispose();
          else {
            release = reader.beginClose(first);
            if (cancellation === 'completed Close') release();
          }
        });
      }
      return key;
    }, f.file, true);
    await reader.discover();
    const decipher = t.mock.method(require('node:crypto'), 'createDecipheriv');
    const decode = t.mock.method(reader.replay.codec, 'decode');
    await assert.rejects(reader.restoreReplay(first, undefined, controller.signal), { name: 'AbortError' });
    assert.equal(decipher.mock.callCount(), 0);
    assert.equal(decode.mock.callCount(), 0);
    assert.ok(suppliedKey.every(byte => byte === 0));
    assert.deepEqual(f.errors, []);
    assert.deepEqual(fs.readFileSync(file), before);
    cancel = false;
    if (cancellation !== 'storage disposal') {
      assert.deepEqual((await reader.restoreReplay(peer)).terminal.ui.replay.lines, peer.terminal.ui.replay.lines);
      release?.();
      assert.deepEqual((await reader.restoreReplay(first)).terminal.ui.replay.lines, first.terminal.ui.replay.lines);
    }
  });
}

for (const lateKey of ['resolve', 'reject']) {
  test(`confirmed Close retires active and queued replay loads before a late key ${lateKey}`, async t => {
    const f = fixture(t), entry = session(), writer = f.create();
    await f.register(writer, [entry]);
    assert.equal(await writer.save([entry]), true);
    const key = Promise.withResolvers(), started = Promise.withResolvers();
    let requests = 0;
    const reader = f.create(() => { requests++; started.resolve(); return key.promise; });
    await reader.discover();
    const decode = t.mock.method(reader.replay.codec, 'decode');
    const active = assert.rejects(reader.restoreReplay(entry), { name: 'AbortError' });
    await started.promise;
    const queued = assert.rejects(reader.restoreReplay(entry), { name: 'AbortError' });
    const release = reader.beginClose(entry);
    release();
    const secret = await f.keys.readKey(entry.terminal.runtime);
    if (lateKey === 'resolve') key.resolve(secret);
    else { secret.fill(0); key.reject(new Error('Late key failure')); }
    await Promise.all([active, queued]);
    assert.equal(requests, 1, 'queued cancelled load never requests another key');
    assert.equal(decode.mock.callCount(), 0);
    assert.ok(secret.every(byte => byte === 0));
    assert.deepEqual(f.errors, [], 'late failures from cancelled work remain silent');
  });
}

test('confirmed Close aborts an active replay file stream before key retrieval', async t => {
  const f = fixture(t), entry = session(), writer = f.create();
  await f.register(writer, [entry]);
  assert.equal(await writer.save([entry]), true);
  let keys = 0, release;
  const reader = f.create(async identity => { keys++; return f.keys.readKey(identity); });
  await reader.discover();
  const open = fs.promises.open.bind(fs.promises);
  t.mock.method(fs.promises, 'open', async (...args) => {
    const handle = await open(...args);
    const createReadStream = handle.createReadStream.bind(handle);
    t.mock.method(handle, 'createReadStream', options => {
      const stream = createReadStream(options);
      stream.once('data', () => { release = reader.beginClose(entry); });
      return stream;
    });
    return handle;
  });
  await assert.rejects(reader.restoreReplay(entry), { name: 'AbortError' });
  assert.equal(keys, 0);
  assert.deepEqual(f.errors, []);
  release();
});

test('Windows reattachment cancellation reaches replay decoding after the key reply', async t => {
  const { fixture: brokerFixture } = require('../helpers/broker-helper.cjs');
  const entry = session(), controller = new AbortController();
  let reader, release, suppliedKey;
  const helper = brokerFixture(async ({ stage, reply }) => {
    if (stage === 1) reply(entry.terminal.runtime);
    else if (stage === 2) reply(Buffer.alloc(32, 1));
    else {
      const key = await f.keys.readKey(entry.terminal.runtime);
      reply(key); key.fill(0);
      setImmediate(() => { controller.abort(); release = reader.beginClose(entry); });
    }
  });
  const f = fixture(t, { './windowsRuntimeSelection': helper.runtime }), writer = f.create();
  await f.register(writer, [entry]);
  assert.equal(await writer.save([entry]), true);
  reader = f.create(undefined, f.file, true);
  const [discovered] = await reader.discover();
  const load = reader.replay.load.bind(reader.replay);
  t.mock.method(reader.replay, 'load', (identity, record, readKey, signal) => load(identity, record,
    async selected => { suppliedKey = await readKey(selected); return suppliedKey; }, signal));
  const decode = t.mock.method(reader.replay.codec, 'decode');
  await assert.rejects(reader.prepareReattachment(discovered, undefined, helper.selection(), controller.signal), { name: 'AbortError' });
  await reader.replay.operations.get(reader.replay.filePath(entry.terminal.runtime));
  assert.equal(decode.mock.callCount(), 0);
  assert.ok(suppliedKey.every(byte => byte === 0));
  assert.deepEqual(f.errors, []);
  release();
});
