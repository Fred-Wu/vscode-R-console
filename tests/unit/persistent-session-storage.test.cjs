const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { test } = require('node:test');
const loadSource = require('../helpers/load-source.cjs');
const { registryKeys } = require('../helpers/registry-keys.cjs');
const { session } = require('../helpers/persistent-session.cjs');
const { PersistentSessionRegistry, PersistentSessionStorage } = loadSource('src/Runtime/sessions/persistentSessionRegistry.ts');

function fixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'r-console-memory-session-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const file = path.join(directory, `persistent-sessions-v${loadSource("src/Runtime/backend/backendProtocol.ts").BACKEND_PROTOCOL_VERSION}.json`);
  const historicalFile = path.join(directory, 'persistent-sessions.json');
  const keys = registryKeys(), memory = new Map(), events = [], errors = [], state = new Map();
  const discoveryState = { get: key => structuredClone(state.get(key)), update: async (key, value) => { state.set(key, structuredClone(value)); } };
  const store = {
    async load(scope) {
      events.push('discover');
      return { records: [...memory.values()].filter(row => row.scope === scope).map(row => row.record), complete: true };
    },
    async save(identity, scope, record) {
      events.push('register');
      memory.set(`${identity.sessionId}:${identity.pid}`, { scope, record: structuredClone(record) });
    },
  };
  const create = (readKey = keys.readKey, filePath = file) => {
    const registry = new PersistentSessionStorage(filePath, async identity => {
      events.push(`key:${identity.sessionId}`);
      return readKey(identity);
    }, message => errors.push(message), undefined, store, discoveryState);
    t.after(() => registry.dispose());
    return registry;
  };
  return { directory, file, historicalFile, keys, memory, store, create, events, errors, state, discoveryState };
}

function assertRuntimeOnly(restored, entry) {
  assert.equal(restored.runtimeOnly, true);
  assert.deepEqual(restored.terminal.runtime, entry.terminal.runtime);
  assert.deepEqual(restored.terminal.options, entry.terminal.options);
  assert.deepEqual(restored.terminal.ui.replay.lines, []);
  assert.equal(restored.terminal.ui.inputText, undefined);
  assert.equal(restored.terminal.ui.promptReady, false);
}

async function runtimeProcess(t) {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  await once(child, 'spawn');
  t.after(() => child.kill());
  return { pid: child.pid, async stop() { const exited = once(child, 'exit'); child.kill(); await exited; } };
}

for (const layer of ['storage', 'registry']) {
  for (const automatic of [[false, true], [true, false, true], [true, true]]) {
    const order = automatic.map(value => value ? 'automatic' : 'explicit').join(' then ');
    test(`${layer} coalesces ${order} without downgrading explicit saves`, async t => {
      const f = fixture(t), entry = session();
      const registry = layer === 'storage' ? f.create() : new PersistentSessionRegistry(f.file, f.keys.readKey);
      t.after(() => registry.dispose());
      if (layer === 'registry') await registry.prepare();
      let idle = true;
      const pending = automatic.map((value, index) => {
        entry.terminal.ui.replay.lines = [`snapshot ${index}`];
        return registry.save([entry], value ? () => idle : undefined);
      });
      assert.ok(pending.every(result => result === pending[0]), 'queued saves must still coalesce');
      idle = false;
      const expected = automatic.includes(false);
      assert.deepEqual(await Promise.all(pending), automatic.map(() => expected));
      assert.equal(fs.existsSync(f.file), expected);
      if (expected) assert.deepEqual(f.keys.read(f.file).sessions[0].terminal.ui, entry.terminal.ui);
      assert.deepEqual(f.errors, []);
    });
  }
}

for (const stage of ['prepare', 'registration', 'key', 'verification']) test(`automatic replay defers when R resumes during ${stage}`, { timeout: 10000 }, async t => {
  const f = fixture(t), entry = session();
  let idle = true, pause = true, release, entered, encodes = 0;
  const waiting = new Promise(resolve => { entered = resolve; });
  const gate = new Promise(resolve => { release = resolve; });
  t.after(() => release());
  const suspend = async () => { if (pause) { entered(); await gate; } };
  const registry = f.create(async identity => {
    if (stage === 'key') await suspend();
    return f.keys.readKey(identity);
  });
  if (stage === 'registration') {
    const register = f.store.save.bind(f.store);
    f.store.save = async (...args) => { await suspend(); return register(...args); };
  } else if (stage === 'prepare' || stage === 'verification') {
    const method = stage === 'prepare' ? 'prepare' : 'assertRegistryUnchanged';
    const original = registry.replay[method].bind(registry.replay);
    registry.replay[method] = async (...args) => { await original(...args); await suspend(); };
  }
  const encode = registry.replay.codec.encode;
  registry.replay.codec.encode = record => { encodes++; assert.equal(idle, true); return encode(record); };
  const saving = registry.save([entry], () => idle);
  await waiting;
  idle = false;
  release();
  assert.equal(await saving, false);
  assert.equal(encodes, stage === 'verification' ? 1 : 0);
  assert.equal(fs.existsSync(f.file), false, 'a deferred save does not replace replay');
  assert.deepEqual(f.errors, [], 'resuming execution is not a persistence failure');
  assert.equal(registry.canSaveReplay, true, 'deferral must not pause retries');
  idle = true; pause = false;
  assert.equal(await registry.save([entry], () => idle), true);
  assert.equal(encodes, stage === 'verification' ? 2 : 1);
  assert.ok(fs.existsSync(f.file));
});

test('disk-full replay saving is ineligible until explicit Retry, while cleanup remains available', async t => {
  const f = fixture(t), entry = session(), registry = f.create();
  const write = registry.replay.writeRegistryRows.bind(registry.replay);
  registry.replay.writeRegistryRows = async () => { throw Object.assign(new Error('disk full'), { code: 'ENOSPC' }); };
  assert.equal(await registry.save([entry]), false);
  assert.equal(registry.canSaveReplay, false);
  let clones = 0;
  entry.toJSON = () => { clones++; throw new Error('paused replay must not be cloned'); };
  assert.equal(await registry.save([entry], () => true), false);
  assert.equal(clones, 0);
  assert.equal(await registry.cleanup(), true);
  assert.equal(registry.canSaveReplay, false);
  delete entry.toJSON;
  registry.replay.writeRegistryRows = write;
  registry.retry();
  assert.equal(registry.canSaveReplay, true);
  assert.equal(await registry.save([entry], () => true), true);
});

test('discovery bypasses blocked replay work and never decodes replay, retrieves keys, or launches a helper', async t => {
  const f = fixture(t), entry = session(), writer = f.create();
  await writer.save([entry]);
  const ciphertext = fs.readFileSync(f.file, 'utf8');
  const reader = f.create();
  reader.queue = new Promise(() => {});
  reader.replay.load = () => { throw new Error('discovery must not load replay'); };
  reader.replay.prepare = () => { throw new Error('discovery must not inspect replay envelopes'); };
  f.events.length = 0;
  const [found] = await reader.discover();
  assertRuntimeOnly(found, entry);
  assert.deepEqual(f.events, ['discover']);
  assert.equal(fs.readFileSync(f.file, 'utf8'), ciphertext);
});

for (const source of ['versioned', 'unversioned']) test(`selected ${source} replay preserves other runtimes and their ciphertext`, async t => {
  const f = fixture(t), first = session(), second = session();
  await f.create().save([first, second]);
  const sourceFile = source === 'unversioned' ? f.historicalFile : f.file;
  if (source === 'unversioned') {
    f.keys.seed(sourceFile, f.keys.read(f.file));
    fs.unlinkSync(f.file);
  }
  const before = JSON.parse(fs.readFileSync(sourceFile));
  assert.equal(before.version, 1, 'storage format remains independent of runtime protocol');
  const reader = f.create(), discovered = await reader.discover();
  f.events.length = 0;
  assert.deepEqual(await reader.restoreReplay(discovered[1]), second);
  assert.deepEqual(f.events, [`key:${second.terminal.runtime.sessionId}`]);
  assert.equal(reader.failure, undefined, 'unrequested replay is not a failed check');
  second.terminal.ui.replay.lines = ['new submitted output'];
  await reader.save([second]);
  assert.deepEqual(JSON.parse(fs.readFileSync(sourceFile)).sessions.find(row => row.sessionId === first.terminal.runtime.sessionId), before.sessions[0]);
  assert.equal(f.events.filter(event => event === `key:${first.terminal.runtime.sessionId}`).length, 0);
});

test('saving discovered metadata never replaces historical replay, including after key recovery', async t => {
  const f = fixture(t), original = session();
  await f.create().save([original]);
  const ciphertext = fs.readFileSync(f.file, 'utf8');
  let blocked = true;
  const reader = f.create(async identity => {
    if (blocked) throw new Error('temporary outage');
    return f.keys.readKey(identity);
  });
  const [found] = await reader.discover();
  assertRuntimeOnly(await reader.restoreReplay(found), original);
  blocked = false; reader.retry();
  await reader.save([found]);
  assert.equal(fs.readFileSync(f.file, 'utf8'), ciphertext);
  assert.deepEqual(await reader.restoreReplay(found), original);
});

test('a new runtime saves without discovery or historical key retrieval and retains old ciphertext', async t => {
  const f = fixture(t), old = session(), current = session();
  await f.create().save([old]);
  const before = JSON.parse(fs.readFileSync(f.file)).sessions[0];
  f.events.length = 0;
  const writer = f.create(identity => {
    assert.equal(identity.sessionId, current.terminal.runtime.sessionId);
    return f.keys.readKey(identity);
  });
  assert.equal(await writer.save([current]), true);
  assert.deepEqual(f.events, ['register', `key:${current.terminal.runtime.sessionId}`]);
  assert.deepEqual(JSON.parse(fs.readFileSync(f.file)).sessions.find(row => row.sessionId === old.terminal.runtime.sessionId), before);
});

for (const failure of ['missing', 'malformed', 'not a file', 'bad authentication tag', 'key unavailable']) {
  test(`selected reattachment remains available with ${failure} replay`, async t => {
    const f = fixture(t), entry = session();
    await f.create().save([entry]);
    if (failure === 'missing') fs.unlinkSync(f.file);
    if (failure === 'malformed') fs.writeFileSync(f.file, '{broken');
    if (failure === 'not a file') { fs.unlinkSync(f.file); fs.mkdirSync(f.file); }
    if (failure === 'bad authentication tag') {
      const damaged = JSON.parse(fs.readFileSync(f.file));
      damaged.sessions[0].tag = Buffer.alloc(16).toString('base64');
      fs.writeFileSync(f.file, JSON.stringify(damaged));
    }
    const reader = f.create(identity => {
      if (failure === 'key unavailable') throw new Error('broker unavailable');
      return f.keys.readKey(identity);
    });
    f.events.length = 0;
    const [found] = await reader.discover();
    assert.deepEqual(f.events, ['discover']);
    assertRuntimeOnly(await reader.restoreReplay(found), entry);
    const current = session();
    await reader.save([found, current]);
    assert.equal((await reader.discover()).length, 2, 'live runtime registration survives replay failure');
    if (failure === 'malformed') assert.equal(fs.readFileSync(f.file, 'utf8'), '{broken');
    if (failure === 'not a file') assert.equal(fs.statSync(f.file).isDirectory(), true);
  });
}

test('successful attachment can save fresh output after unavailable replay without saving drafts', async t => {
  const f = fixture(t), original = session();
  await f.create().save([original]);
  let blocked = true;
  const reader = f.create(identity => {
    if (blocked) throw new Error('temporary outage');
    return f.keys.readKey(identity);
  });
  const [found] = await reader.discover();
  assertRuntimeOnly(await reader.restoreReplay(found), original);
  // The terminal exports a new snapshot after attachment; discovery metadata stays marked.
  const current = { terminal: structuredClone(found.terminal), location: found.location };
  current.terminal.ui.replay.lines = ['R> 2 + 2', '[1] 4'];
  current.terminal.ui.inputText = 'unsubmitted';
  current.terminal.ui.inputCursorPosition = 3;
  blocked = false; reader.retry();
  assert.equal(await reader.save([current]), true);
  const saved = f.keys.read(f.file).sessions[0].terminal.ui;
  assert.deepEqual(saved.replay.lines, current.terminal.ui.replay.lines);
  assert.equal(saved.inputText, undefined);
  assert.equal(saved.inputCursorPosition, undefined);
});

test('startup registration bypasses blocked replay and stores only runtime options', async t => {
  const f = fixture(t), registry = f.create(), entry = session();
  registry.queue = new Promise(() => {});
  await registry.registerRuntime(entry.terminal.runtime, { ...entry.terminal.options, env: { SECRET: 'excluded' } });
  assert.equal(fs.existsSync(f.file), false);
  assert.equal(f.state.size, 0, 'registration keeps discovery metadata in runtime memory');
  assert.equal([...f.memory.values()][0].record.terminal.options.env, undefined);
  assertRuntimeOnly((await f.create().discover())[0], entry);
  assert.equal(f.state.size, 0, 'discovery does not persist broker metadata');
});

test('concurrent activation and manager discovery share one pass, then Refresh reads runtime memory again', async t => {
  const f = fixture(t), entry = session(), registry = f.create();
  let release, loads = 0;
  f.store.load = () => { loads++; return new Promise(resolve => { release = resolve; }); };
  const activation = registry.discover(), manager = registry.discover();
  assert.equal(loads, 1);
  release({ records: [entry], complete: true });
  const [startup, opened] = await Promise.all([activation, manager]);
  assertRuntimeOnly(startup[0], entry);
  assert.deepEqual(opened, startup);
  const refresh = registry.discover();
  assert.equal(loads, 2);
  release({ records: [], complete: true });
  assert.deepEqual(await refresh, []);
  assert.equal(f.state.size, 0);
});

test('failed registration stays retryable and rejects after disposal', async t => {
  const f = fixture(t), registry = f.create(), entry = session(), save = f.store.save;
  f.store.save = async () => { throw new Error('broker unavailable'); };
  await assert.rejects(registry.registerRuntime(entry.terminal.runtime, entry.terminal.options), /could not register/);
  f.store.save = save; registry.retry();
  await registry.registerRuntime(entry.terminal.runtime, entry.terminal.options);
  assert.equal(f.memory.size, 1);
  registry.dispose();
  await assert.rejects(registry.registerRuntime(entry.terminal.runtime, entry.terminal.options), /disposed/);
});

test('confirmed shutdown cleans up without decrypting survivors or discovering brokers', async t => {
  const f = fixture(t), dead = await runtimeProcess(t), first = session({ pid: dead.pid }), survivor = session();
  await f.create().save([first, survivor]);
  const retained = JSON.parse(fs.readFileSync(f.file)).sessions[1];
  await dead.stop(); f.events.length = 0;
  const cleanup = f.create(() => { throw new Error('cleanup must not retrieve keys'); });
  assert.equal(await cleanup.cleanup(), true);
  assert.deepEqual(f.events, []);
  assert.deepEqual(JSON.parse(fs.readFileSync(f.file)).sessions, [retained]);
});

test('external registry changes remain protected by the digest check', async t => {
  const f = fixture(t), registry = f.create(), entry = session();
  await registry.save([entry]);
  const original = fs.readFileSync(f.file, 'utf8') + '\n'; fs.writeFileSync(f.file, original);
  assert.equal(await registry.save([entry]), false);
  assert.equal(fs.readFileSync(f.file, 'utf8'), original);
  registry.retry();
  assert.equal(await registry.save([entry]), true);
});

test('discovery failures return available status without automatic retry', async t => {
  const f = fixture(t), registry = f.create(); let attempts = 0;
  f.store.load = async () => { attempts++; throw new Error('discovery unavailable'); };
  assert.deepEqual(await registry.discover(), []);
  assert.equal(attempts, 1);
  assert.equal(registry.discovery.complete, false);
  assert.equal(f.errors.length, 0, 'the manager presents discovery status');
  await registry.save([]);
  assert.equal(attempts, 1);
  await registry.discover();
  assert.equal(attempts, 2);
});

async function restoreAll(storage) {
  const entries = await storage.discover();
  return Promise.all(entries.map(entry => storage.restoreReplay(entry)));
}

test("replay cannot reconnect once runtime credentials are gone", async t => {
  const { file, memory, create } = fixture(t);
  const entry = session();
  const registry = create();

  assert.equal(await registry.save([entry]), true);
  registry.dispose();
  memory.clear();
  const restored = create();
  assert.deepEqual(await restored.discover(), []);
  assert.equal(await restored.save([]), true);
  assert.equal(fs.existsSync(file), true, "live unreadable replay is retained for retry");
});

test("runtime discovery and replay remain scoped to their original window", async t => {
  const { file, create } = fixture(t);
  const entry = session(), registry = create();
   await registry.save([entry]); registry.dispose();
  const other = file + ".other";
  fs.copyFileSync(file, other);
  assert.deepEqual(await create(undefined, other).discover(), []);
});

test("a replay encoding failure still registers the session in runtime memory", async t => {
  const { file, memory, create } = fixture(t);
  const entry = session();
  entry.terminal.ui.invalidCycle = entry.terminal.ui;
  const registry = create();

  assert.equal(await registry.save([entry]), false);
  assert.equal(fs.existsSync(file), false);
  assert.equal(memory.size, 1);
  registry.dispose();
  assertRuntimeOnly((await restoreAll(create()))[0], entry);
});

test("duplicate identities are rejected before registering or replacing data", async t => {
  const { file, memory, create } = fixture(t);
  const registry = create(), entry = session();

  assert.equal(await registry.save([entry, structuredClone(entry)]), false);
  assert.equal(memory.size, 0);
  assert.equal(fs.existsSync(file), false);
});

test("disposing during session registration cannot write replay", async t => {
  const { file, store, create } = fixture(t);
  let release, started;
  const began = new Promise(resolve => { started = resolve; });
  store.save = () => { started(); return new Promise(resolve => { release = resolve; }); };
  const registry = create();
  const save = registry.save([session()]); await began;
  registry.dispose(); release();
  assert.equal(await save, false);
  assert.equal(fs.existsSync(file), false);
});

test("a protocol upgrade retains memory-only sessions for authenticated shutdown without persisting their credentials", async t => {
  const { file, store, keys, create } = fixture(t);
  const entry = session(), original = create();
   await original.save([entry]); original.dispose();
  fs.unlinkSync(file);
  const { PersistentSessionStorage: UpgradedStorage } = loadSource("src/Runtime/sessions/persistentSessionRegistry.ts", {
    "../backend/backendProtocol": { BACKEND_PROTOCOL_VERSION: entry.terminal.runtime.protocolVersion + 1 },
  });
  const upgraded = new UpgradedStorage(file.replace(/-v\d+\.json$/, `-v${entry.terminal.runtime.protocolVersion + 1}.json`), keys.readKey, undefined, undefined, store);
  t.after(() => upgraded.dispose());
  assert.deepEqual(await upgraded.discover(), []);
  assert.equal(upgraded.legacySessions.length, 1);
  assert.deepEqual(upgraded.legacySessions[0].terminal.runtime, entry.terminal.runtime);
  assert.equal(await upgraded.save([]), true);
  assert.equal(fs.existsSync(file), false);
  assert.deepEqual(await upgraded.discover(), []);
  assert.equal(upgraded.legacySessions.length, 1, "dismissal and reload retain shutdown access");
  assert.equal(await upgraded.forgetLegacySession(upgraded.legacySessions[0]), false, "live runtime must remain available for verified shutdown");
});

test("per-session replay keys are fetched per operation and erased on success and authentication failure", async t => {
  const { file, keys, store } = fixture(t);
  const copies = [];
  const reader = async identity => {
    const key = await keys.readKey(identity); copies.push(key); return key;
  };
  const create = () => {
    const registry = new PersistentSessionStorage(file, reader, undefined, undefined, store);
    t.after(() => registry.dispose()); return registry;
  };
  const first = session(), second = session(), writer = create();

  await writer.save([first, second]);
  assert.equal(copies.length, 2);
  assert.ok(copies.every(key => key.equals(Buffer.alloc(32))));
  const runtimeKeys = [...keys.runtimes.values()].map(item => item.key);
  assert.notDeepEqual(runtimeKeys[0], runtimeKeys[1], "each session owns a different key");
  await writer.save([first, second]);
  assert.equal(copies.length, 4, "the next save cannot reuse either operation key");
  assert.deepEqual(await restoreAll(create()), [first, second]);
  assert.equal(copies.length, 6);
  const data = JSON.parse(fs.readFileSync(file));
  data.sessions[0].tag = Buffer.alloc(16).toString("base64");
  fs.writeFileSync(file, JSON.stringify(data));
  const restored = await restoreAll(create());
  assert.equal(restored.length, 2, "bad replay does not prevent runtime discovery");
  assert.equal(copies.length, 8);
  assert.ok(copies.every(key => key.equals(Buffer.alloc(32))), "failed decryption also clears its key");
});

test("credential-bearing records are rejected before they enter the save queue", async t => {
  const { create, memory, file, keys } = fixture(t);
  const registry = create(), entry = session();
   await registry.save([entry]);
  const original = fs.readFileSync(file);
  const invalid = session({ authToken: "a".repeat(64) });
  assert.equal(await registry.save([invalid]), false);
  assert.equal(registry.scheduledSave, undefined);
  assert.equal(memory.size, 1);
  assert.deepEqual(fs.readFileSync(file), original);
  assert.equal(keys.read(file).sessions[0].terminal.runtime.authToken, undefined);
});


function historicalBootstrap(t, entry, contents = '{obsolete') {
  const file = path.join(os.tmpdir(), `r-console-session-${entry.terminal.runtime.sessionId}.json`);
  fs.writeFileSync(file, contents);
  t.after(() => fs.rmSync(file, { force: true, recursive: true }));
  return file;
}

test('confirmed partial shutdown deletes only its bootstrap and retains the registry until all sessions stop', async t => {
  const { historicalFile: file, create } = fixture(t);
  const first = await runtimeProcess(t), second = await runtimeProcess(t);
  const old = [session({ protocolVersion: 2, pid: first.pid }), session({ protocolVersion: 3, pid: second.pid })];
  const bootstraps = old.map(entry => historicalBootstrap(t, entry));
  const original = JSON.stringify({ sessions: old });
  fs.writeFileSync(file, original);
  const registry = create(); await registry.save([]);
  assert.ok(bootstraps.every(file => fs.existsSync(file)), 'discovery leaves live bootstrap files untouched');
  assert.equal(await registry.forgetLegacySession(old[0]), false);
  assert.ok(bootstraps.every(file => fs.existsSync(file)), 'unconfirmed termination preserves both artifacts');
  await first.stop();
  assert.equal(await registry.forgetLegacySession(old[0]), true);
  assert.equal(fs.existsSync(bootstraps[0]), false);
  assert.equal(fs.existsSync(bootstraps[1]), true);
  assert.equal(fs.readFileSync(file, 'utf8'), original);
  await second.stop();
  assert.equal(await registry.forgetLegacySession(old[1]), true);
  assert.equal(fs.existsSync(bootstraps[1]), false);
  assert.equal(fs.existsSync(file), false);
});

test('first persistence save removes leftover bootstrap and registry only for already exited sessions', async t => {
  const { historicalFile: file, create } = fixture(t);
  const process = await runtimeProcess(t), old = session({ protocolVersion: 2, pid: process.pid });
  const bootstrap = historicalBootstrap(t, old);
  fs.writeFileSync(file, JSON.stringify({ sessions: [old] }));
  await process.stop();
  await create().save([]);
  assert.equal(fs.existsSync(bootstrap), false);
  assert.equal(fs.existsSync(file), false);
});

for (const recovery of ['new console', 'forget']) {
  test(`partial legacy cleanup clears a recovered failure through ${recovery}`, async t => {
    const f = fixture(t), first = await runtimeProcess(t), second = await runtimeProcess(t);
    const old = [session({ protocolVersion: 2, pid: first.pid }), session({ protocolVersion: 3, pid: second.pid })];
    const bootstraps = old.map(entry => historicalBootstrap(t, entry));
    const original = JSON.stringify({ sessions: old });
    fs.writeFileSync(f.historicalFile, original);
    let blocked = true, removals = 0, now = Date.now();
    const clock = Date.now; Date.now = () => now; t.after(() => { Date.now = clock; });
    const { PersistentSessionStorage: Storage } = loadSource('src/Runtime/sessions/persistentSessionRegistry.ts', { fs: {
      ...fs, promises: { ...fs.promises, async unlink(target) {
        if (target === bootstraps[0]) {
          removals++;
          if (blocked) throw Object.assign(new Error('bootstrap locked'), { code: 'EBUSY' });
        }
        return fs.promises.unlink(target);
      } },
    } });
    const messages = [];
    const registry = new Storage(f.file, f.keys.readKey, message => messages.push(message), undefined, f.store);
    t.after(() => registry.dispose());
    await registry.save([]); await first.stop();
    assert.equal(await registry.forgetLegacySession(old[0]), false);
    assert.equal(registry.hasPendingCleanup, true);
    assert.equal(registry.cleanupRetryable, true);
    await registry.save([]);
    assert.equal(removals, 1, 'contention observes the retry delay');
    blocked = false; now += 5001;
    if (recovery === 'new console') assert.equal(await registry.cleanup(undefined, true), true);
    else assert.equal(await registry.forgetLegacySession(old[0]), true);
    assert.equal(fs.existsSync(bootstraps[0]), false);
    assert.equal(fs.existsSync(bootstraps[1]), true);
    assert.equal(fs.readFileSync(f.historicalFile, 'utf8'), original);
    assert.equal(registry.hasPendingCleanup, false, 'intentional retention is not failed cleanup');
    assert.equal(registry.cleanupRetryable, false);
    assert.equal(registry.failure, undefined);
    assert.equal(messages.length, 1);
    await second.stop(); await registry.save([]);
    assert.equal(fs.existsSync(bootstraps[1]), false);
    assert.equal(fs.existsSync(f.historicalFile), false);
  });
}

test('failed bootstrap deletion retains the registry and retries cleanup after process exit', async t => {
  const { historicalFile: file, create } = fixture(t);
  const process = await runtimeProcess(t), old = session({ protocolVersion: 2, pid: process.pid });
  const bootstrap = historicalBootstrap(t, old), original = JSON.stringify({ sessions: [old] });
  fs.writeFileSync(file, original);
  const registry = create(); await registry.save([]);
  await process.stop();
  const unlink = fs.promises.unlink;
  fs.promises.unlink = async target => {
    if (target === bootstrap) throw Object.assign(new Error('bootstrap locked'), { code: 'EACCES' });
    return unlink(target);
  };
  try {
    assert.equal(await registry.forgetLegacySession(old), false);
    assert.equal(await registry.save([]), false);
    assert.equal(fs.readFileSync(file, 'utf8'), original);
    assert.equal(fs.existsSync(bootstrap), true);
  } finally { fs.promises.unlink = unlink; }
  registry.retry();
  assert.equal(await registry.save([]), true);
  assert.equal(fs.existsSync(file), false);
  assert.equal(fs.existsSync(bootstrap), false);
});

test('bootstrap cleanup unlinks a symlink without reading or deleting its target', { skip: process.platform === 'win32' }, async t => {
  const { historicalFile: file, directory, create } = fixture(t);
  const process = await runtimeProcess(t), old = session({ protocolVersion: 2, pid: process.pid });
  const bootstrap = historicalBootstrap(t, old), target = path.join(directory, 'unrelated.txt');
  fs.writeFileSync(target, 'preserved'); fs.unlinkSync(bootstrap); fs.symlinkSync(target, bootstrap);
  fs.writeFileSync(file, JSON.stringify({ sessions: [old] }));
  await process.stop(); await create().save([]);
  assert.equal(fs.existsSync(bootstrap), false);
  assert.equal(fs.readFileSync(target, 'utf8'), 'preserved');
  assert.equal(fs.existsSync(file), false);
});

for (const cleanupError of [undefined, 'EBUSY', 'EACCES']) test(`last incompatible runtime exit retains cleanup work until historical replay is removed (${cleanupError ?? 'success'})`, async t => {
  const f = fixture(t), old = await runtimeProcess(t), entry = session({ pid: old.pid });
  await f.create().save([entry]);
  const nextProtocol = entry.terminal.runtime.protocolVersion + 1;
  const { PersistentSessionStorage: UpgradedStorage } = loadSource('src/Runtime/sessions/persistentSessionRegistry.ts', {
    '../backend/backendProtocol': { BACKEND_PROTOCOL_VERSION: nextProtocol },
  });
  const registry = new UpgradedStorage(f.file.replace(/-v\d+\.json$/, `-v${nextProtocol}.json`),
    () => { throw new Error('cleanup must not decrypt'); }, undefined, undefined, f.store);
  t.after(() => registry.dispose());
  assert.deepEqual(await registry.discover(), []);
  assert.equal(registry.legacySessions.length, 1);
  assert.equal(registry.hasLegacyPersistence, true);
  f.events.length = 0;
  await old.stop();
  assert.deepEqual(registry.legacySessions, [], 'manager inspection may prune before the next cleanup');
  assert.equal(registry.hasLegacyPersistence, true, 'ended legacy runtime still requires cleanup');
  assert.equal(registry.hasPendingCleanup, true);
  assert.equal(registry.hasLegacyPersistence, true, 'the next explicit cleanup must still see the work');
  const historical = registry.historical.find(store => store.filePath === f.file);
  const write = historical.writeRegistryRows.bind(historical);
  if (cleanupError) {
    historical.writeRegistryRows = async () => { throw Object.assign(new Error('cleanup denied'), { code: cleanupError }); };
    assert.equal(await registry.cleanup(), false);
    assert.equal(fs.existsSync(f.file), true);
    assert.equal(registry.hasLegacyPersistence, true);
    assert.equal(registry.hasPendingCleanup, true);
    historical.writeRegistryRows = write;
    registry.retry();
  }
  assert.equal(await registry.cleanup(), true);
  assert.equal(fs.existsSync(f.file), false);
  assert.equal(registry.hasLegacyPersistence, false);
  assert.equal(registry.hasPendingCleanup, false);
  assert.deepEqual(f.events, [], 'cleanup neither scans brokers nor retrieves replay keys');
});

for (const damagedHistorical of [false, true]) test(`confirmed broker-discovered shutdown cleans ciphertext across historical files (damaged=${damagedHistorical})`, async t => {
  const f = fixture(t), old = await runtimeProcess(t), entry = session({ pid: old.pid });
  await f.create().save([entry]);
  const { PersistentSessionStorage: UpgradedStorage } = loadSource('src/Runtime/sessions/persistentSessionRegistry.ts', {
    '../backend/backendProtocol': { BACKEND_PROTOCOL_VERSION: entry.terminal.runtime.protocolVersion + 1 },
  });
  const registry = new UpgradedStorage(f.file.replace(/-v\d+\.json$/, `-v${entry.terminal.runtime.protocolVersion + 1}.json`), () => { throw new Error('cleanup must not decrypt'); }, undefined, undefined, f.store);
  t.after(() => registry.dispose());
  await registry.discover();
  const selected = registry.legacySessions[0];
  assert.ok(selected);
  if (damagedHistorical) fs.writeFileSync(f.historicalFile, '{broken');
  await old.stop();
  assert.equal(await registry.forgetLegacySession(selected), !damagedHistorical);
  assert.equal(fs.existsSync(f.file), false);
  assert.equal(registry.hasPendingCleanup, false);
  assert.equal(registry.hasLegacyPersistence, false);
  if (damagedHistorical) {
    assert.equal(fs.readFileSync(f.historicalFile, 'utf8'), '{broken');
    assert.ok(registry.failure, 'preserve the affected file failure while cleaning other files');
  }
});


for (const withBroker of [false, true]) test(`future protocol upgrade merges historical metadata on first discovery and Refresh (broker=${withBroker})`, async t => {
  const f = fixture(t), old = session({ protocolVersion: 2 });
  const broker = session();
  const nextProtocol = broker.terminal.runtime.protocolVersion + 1;
  const { PersistentSessionStorage: UpgradedStorage } = loadSource('src/Runtime/sessions/persistentSessionRegistry.ts', {
    '../backend/backendProtocol': { BACKEND_PROTOCOL_VERSION: nextProtocol },
  });
  if (withBroker) f.store.load = async () => { f.events.push('discover'); return { records: [broker], complete: true }; };
  const original = JSON.stringify({ sessions: [old] });
  fs.writeFileSync(f.historicalFile, original);
  const bootstrap = historicalBootstrap(t, old, 'must not be parsed');
  const registry = new UpgradedStorage(f.file.replace(/-v\d+\.json$/, `-v${nextProtocol}.json`),
    () => { throw new Error('no old replay keys'); }, undefined, undefined, f.store, f.discoveryState);
  t.after(() => registry.dispose());
  assert.deepEqual(await registry.discover(), []);
  assert.equal(registry.legacySessions.length, withBroker ? 2 : 1);
  const selected = registry.legacySessions.find(entry => entry.terminal.runtime.sessionId === old.terminal.runtime.sessionId);
  assert.equal(selected.terminal.runtime.authToken, undefined);
  assert.equal(selected.terminal.runtime.sessionId, old.terminal.runtime.sessionId);
  assert.deepEqual(f.events, ['discover']);
  assert.equal(fs.readFileSync(f.historicalFile, 'utf8'), original);
  assert.equal(fs.readFileSync(bootstrap, 'utf8'), 'must not be parsed');
  const shutdown = await registry.resolveLegacySession(selected);
  assert.equal(shutdown.terminal.runtime.authToken, old.terminal.runtime.authToken);
  const later = session({ protocolVersion: 2 });
  fs.writeFileSync(f.historicalFile, JSON.stringify({ sessions: [old, later] }));
  await registry.discover();
  assert.deepEqual(new Set(registry.legacySessions.map(entry => entry.terminal.runtime.sessionId)),
    new Set([old, later, ...(withBroker ? [broker] : [])].map(entry => entry.terminal.runtime.sessionId)));
  fs.writeFileSync(f.historicalFile, '{broken');
  await registry.discover();
  assert.equal(registry.legacySessions.length, withBroker ? 3 : 2, 'unreadable credentials cannot hide indexed sessions');
});

test('historical metadata inspection identifies survivors without broker or replay operations', async t => {
  const f = fixture(t), old = session({ protocolVersion: 2 }), current = session();
  const stopped = await runtimeProcess(t), dead = session({ protocolVersion: 2, pid: stopped.pid });
  await stopped.stop();
  const original = JSON.stringify({ sessions: [old, dead, current] });
  fs.writeFileSync(f.historicalFile, original);
  const bootstrap = historicalBootstrap(t, old, 'not read');
  const registry = f.create(() => { throw new Error('historical inspection must not retrieve keys'); });
  registry.queue = new Promise(() => {});
  registry.replay.prepare = () => { throw new Error('historical inspection must not prepare replay'); };
  f.store.load = () => { throw new Error('historical inspection must not discover brokers'); };
  const found = await registry.inspectLegacySessions();
  assert.equal(found.length, 1);
  assert.equal(found[0].terminal.runtime.sessionId, old.terminal.runtime.sessionId);
  assert.equal(found[0].terminal.runtime.authToken, undefined);
  assert.deepEqual(f.events, []);
  assert.equal(fs.readFileSync(f.historicalFile, 'utf8'), original);
  assert.equal(fs.readFileSync(bootstrap, 'utf8'), 'not read');
});

for (const saved of ['missing', 'encrypted']) test(`historical metadata inspection leaves ${saved} persistence alone`, async t => {
  const f = fixture(t);
  if (saved === 'encrypted') await f.create().save([session()]);
  const before = fs.existsSync(f.file) ? fs.readFileSync(f.file, 'utf8') : undefined;
  f.events.length = 0;
  assert.deepEqual(await f.create().inspectLegacySessions(), []);
  assert.deepEqual(f.events, []);
  assert.equal(fs.existsSync(f.file) ? fs.readFileSync(f.file, 'utf8') : undefined, before);
});


for (const protocolVersion of [1, 2]) test(`declined protocol ${protocolVersion} session survives new-console saves and reload independently of replay`, async t => {
  const f = fixture(t), old = session({ legacy: protocolVersion === 1, protocolVersion });
  const original = JSON.stringify({ sessions: [old] });
  fs.writeFileSync(f.historicalFile, original);
  const bootstrap = historicalBootstrap(t, old, 'retained identity evidence');
  const registry = f.create();
  const [selected] = await registry.inspectLegacySessions();
  const current = session();
  assert.equal(await registry.save([current]), true);
  await registry.cleanup();
  assert.equal(fs.readFileSync(f.historicalFile, 'utf8'), original, 'new launch preserves historical bytes');
  assert.equal(fs.readFileSync(bootstrap, 'utf8'), 'retained identity evidence');
  assert.equal(selected.terminal.runtime.authToken, undefined);
  const saved = f.keys.read(f.file).sessions;
  assert.deepEqual(saved.map(entry => entry.terminal.runtime.sessionId), [current.terminal.runtime.sessionId]);
  assert.deepEqual(saved[0].terminal.ui, current.terminal.ui);
  assert.doesNotMatch(JSON.stringify([...f.state.values()]), /authToken|R> x <- 42/);
  registry.dispose();
  for (const replay of ['intact', 'missing', 'malformed']) {
    if (replay === 'missing') fs.unlinkSync(f.file);
    if (replay === 'malformed') fs.writeFileSync(f.file, '{broken');
    const reloaded = f.create(() => { throw new Error('discovery must not retrieve replay keys'); });
    assert.deepEqual(await reloaded.inspectLegacySessions(), [selected]);
    await reloaded.discover();
    assert.deepEqual(reloaded.legacySessions, [selected]);
    assert.deepEqual(await reloaded.resolveLegacySession(selected), {
      ...selected, terminal: { ...selected.terminal, runtime: { ...selected.terminal.runtime,
        ...(protocolVersion === 2 ? { authToken: old.terminal.runtime.authToken } : {}) } },
    });
    reloaded.dispose();
  }
  // Missing credentials cannot hide the separately indexed manager entry.
  fs.unlinkSync(f.historicalFile);
  const missingCredentials = f.create();
  await missingCredentials.discover();
  assert.deepEqual(missingCredentials.legacySessions, [selected]);
  await assert.rejects(missingCredentials.resolveLegacySession(selected), /shutdown credentials are unavailable/);
  assert.deepEqual(missingCredentials.legacySessions, [selected]);
  assert.equal(fs.existsSync(bootstrap), true, 'extension disposal leaves a living session intact');
});

for (const historical of ['missing', 'malformed', 'non-file']) test(`first activation after a protocol upgrade identifies registered runtimes with ${historical} historical data`, async t => {
  const f = fixture(t), current = session();
  const writer = f.create();
  await writer.registerRuntime(current.terminal.runtime, current.terminal.options);
  assert.deepEqual(writer.legacySessions, []);
  assert.equal(fs.existsSync(f.file), false);
  writer.dispose();
  // Discard duplicate broker metadata left by the earlier implementation.
  f.state.set('rConsole.incompatibleSessions', [current]);
  if (historical === 'malformed') fs.writeFileSync(f.historicalFile, '{broken');
  if (historical === 'non-file') fs.mkdirSync(f.historicalFile);
  f.events.length = 0;
  const nextProtocol = current.terminal.runtime.protocolVersion + 1;
  const { PersistentSessionStorage: UpgradedStorage } = loadSource('src/Runtime/sessions/persistentSessionRegistry.ts', {
    '../backend/backendProtocol': { BACKEND_PROTOCOL_VERSION: nextProtocol },
  });
  const upgraded = new UpgradedStorage(f.file.replace(/-v\d+\.json$/, `-v${nextProtocol}.json`),
    () => { throw new Error('startup must not retrieve keys'); }, undefined, undefined, f.store, f.discoveryState);
  t.after(() => upgraded.dispose());
  assert.deepEqual(await upgraded.discover(), []);
  const found = upgraded.legacySessions;
  assert.equal(found.length, 1);
  assert.equal(found[0].terminal.runtime.sessionId, current.terminal.runtime.sessionId);
  assert.equal(found[0].terminal.runtime.authToken, undefined);
  assert.equal(found[0].terminal.ui, undefined);
  assert.deepEqual(await upgraded.resolveLegacySession(found[0]), found[0], 'confirmed shutdown can resolve broker identity without historical credentials');
  assert.deepEqual(f.events, ['discover']);
  assert.equal(f.state.get('rConsole.incompatibleSessions'), undefined, 'broker metadata must not be persisted');
});

for (const source of ['missing', 'malformed', 'non-file', 'retained']) test(`discovery-index failure recovers with ${source} historical source and preserves current replay`, async t => {
  const operation = source === 'retained' ? 'write' : 'read';
  const f = fixture(t), old = session({ protocolVersion: 2 }), current = session();
  const original = JSON.stringify({ sessions: [old] });
  fs.writeFileSync(f.historicalFile, original);
  if (operation === 'read') {
    const seed = f.create();
    await seed.inspectLegacySessions();
    seed.dispose();
    fs.unlinkSync(f.historicalFile);
  }
  if (source === 'malformed') fs.writeFileSync(f.historicalFile, '{broken');
  if (source === 'non-file') fs.mkdirSync(f.historicalFile);
  let blocked = true, writes = 0;
  const get = f.discoveryState.get, update = f.discoveryState.update;
  f.discoveryState.get = key => {
    if (blocked && operation === 'read') throw Object.assign(new Error('SECRET'), { code: 'EACCES' });
    return get(key);
  };
  f.discoveryState.update = async (key, value) => {
    writes++;
    await update(key, value); // VS Code can update its cache before the disk write fails.
    if (blocked && operation === 'write') throw Object.assign(new Error('SECRET'), { code: 'EACCES' });
  };
  const registry = f.create();
  const historicalReadable = source === 'missing' || source === 'retained';
  if (historicalReadable) assert.equal((await registry.inspectLegacySessions()).length, operation === 'read' ? 0 : 1);
  else await assert.rejects(registry.inspectLegacySessions());
  assert.equal(await registry.save([current]), historicalReadable);
  assert.equal(await registry.cleanup(), historicalReadable);
  assert.equal(writes, operation === 'write' ? 1 : 0, 'a permanent index failure pauses automatic writes');
  assert.equal(registry.catalogRetry.failure.code, 'EACCES');
  assert.equal(f.errors.length, historicalReadable ? 1 : 2);
  assert.doesNotMatch(f.errors.join('\n'), /SECRET/);
  assert.deepEqual(f.keys.read(f.file).sessions.map(entry => entry.terminal.runtime.sessionId), [current.terminal.runtime.sessionId]);
  if (operation === 'write') assert.equal(fs.readFileSync(f.historicalFile, 'utf8'), original);
  blocked = false; registry.retry();
  await registry.discover();
  assert.deepEqual(registry.legacySessions.map(entry => entry.terminal.runtime.sessionId), [old.terminal.runtime.sessionId]);
  assert.equal(await registry.save([current]), historicalReadable);
  assert.equal(writes, operation === 'write' ? 2 : 0, 'retry preserves read metadata and persists a previously rejected write');
  assert.equal(registry.catalogRetry.failure, undefined);
  assert.deepEqual(registry.legacySessions.map(entry => entry.terminal.runtime.sessionId), [old.terminal.runtime.sessionId]);
  assert.deepEqual(f.create().legacySessions.map(entry => entry.terminal.runtime.sessionId), [old.terminal.runtime.sessionId]);
});

for (const replay of ['valid', 'missing', 'malformed', 'non-file']) test(`verified historical exit cleans its persistence independently of ${replay} current replay`, async t => {
  const f = fixture(t), runtime = await runtimeProcess(t), old = session({ protocolVersion: 2, pid: runtime.pid });
  if (replay === 'valid') await f.create().save([session()]);
  if (replay === 'malformed') fs.writeFileSync(f.file, '{broken');
  if (replay === 'non-file') fs.mkdirSync(f.file);
  const current = ['valid', 'malformed'].includes(replay) ? fs.readFileSync(f.file, 'utf8') : undefined;
  const bootstrap = historicalBootstrap(t, old);
  fs.writeFileSync(f.historicalFile, JSON.stringify({ sessions: [old] }));
  const registry = f.create();
  await registry.inspectLegacySessions();
  assert.equal(await registry.forgetLegacySession(old), false);
  assert.equal(registry.legacySessions.length, 1);
  assert.equal(fs.existsSync(bootstrap), true);
  await runtime.stop();
  const cleaned = await registry.forgetLegacySession(old);
  assert.equal(fs.existsSync(f.historicalFile), false, 'historical cleanup must run even when current replay is unavailable');
  assert.equal(cleaned, true);
  assert.equal(registry.legacySessions.length, 0);
  assert.equal(registry.legacyCatalog.size, 0);
  assert.equal(fs.existsSync(bootstrap), false);
  assert.equal(f.state.get('rConsole.incompatibleSessions')?.some(entry => entry.terminal.runtime.sessionId === old.terminal.runtime.sessionId) ?? false, false);
  if (current !== undefined) assert.equal(fs.readFileSync(f.file, 'utf8'), current);
  if (replay === 'non-file') assert.equal(fs.statSync(f.file).isDirectory(), true);
  if (replay === 'missing') assert.equal(fs.existsSync(f.file), false);
});
