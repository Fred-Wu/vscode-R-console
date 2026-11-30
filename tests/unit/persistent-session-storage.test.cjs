const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const loadSource = require("../helpers/load-source.cjs");
const { registryKeys } = require("../helpers/registry-keys.cjs");
const { session } = require("../helpers/persistent-session.cjs");
const { PersistentSessionStorage } = loadSource("src/Runtime/sessions/persistentSessionRegistry.ts");

function fixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "r-console-memory-session-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const file = path.join(directory, "persistent-sessions.json");
  const keys = registryKeys(), memory = new Map();
  const store = {
    async load(scope) { return { records: [...memory.values()].filter(row => row.scope === scope).map(row => row.record), complete: true }; },
    async save(identity, scope, record) {
      const id = `${identity.sessionId}:${identity.pid}`;
      const existing = memory.get(id);
      if (existing) assert.deepEqual(existing, { scope, record });
      memory.set(id, { scope, record: structuredClone(record) });
    },
  };
  const create = (filePath = file) => {
    const registry = new PersistentSessionStorage(filePath, keys.readKey, undefined, undefined, store);
    t.after(() => registry.dispose());
    return registry;
  };
  return { directory, file, keys, memory, store, create };
}

function assertRuntimeOnly(restored, entry) {
  assert.deepEqual(restored.terminal.runtime, entry.terminal.runtime);
  assert.deepEqual(restored.terminal.options, entry.terminal.options);
  assert.deepEqual(restored.terminal.ui.replay.lines, []);
  assert.equal(restored.terminal.ui.inputText, "");
  assert.equal(restored.terminal.ui.promptReady, false);
  assert.equal(restored.terminal.ui.mode, "starting");
  assert.deepEqual(restored.location, { kind: "panel" });
  assert.equal(restored.terminalName, undefined);
}

for (const live of [false, true]) test(`load-time replay key recovery preserves ${live ? 'new live input' : 'detached unsent input'} without a registry reload`, async t => {
  const f = fixture(t), original = session(); original.terminal.ui.inputText = 'saved_draft <- 42';
  const writer = f.create(); await writer.load(); await writer.save([original]);
  const ciphertext = fs.readFileSync(f.file, 'utf8');
  let blocked = true, reads = 0, now = Date.now();
  const clock = Date.now; Date.now = () => now; t.after(() => { Date.now = clock; });
  const registry = new PersistentSessionStorage(f.file, async identity => {
    reads++;
    if (blocked) throw Object.assign(new Error('temporary broker outage'), { code: 'ETIMEDOUT' });
    return f.keys.readKey(identity);
  }, undefined, undefined, f.store);
  t.after(() => registry.dispose());
  const [placeholder] = await registry.load(false);
  assertRuntimeOnly(placeholder, original);
  assert.equal(registry.savedSessionCheckIncomplete, true);
  assert.equal(registry.failure?.operation, 'key', 'suppressed notifications must not hide the unresolved key failure');
  const current = live ? structuredClone(placeholder) : placeholder;
  if (live) current.terminal.ui.inputText = 'new_live_draft <- 99';
  await registry.save([current], false);
  assert.equal(reads, 1, 'heartbeat respects the key retry delay');
  assert.equal(fs.readFileSync(f.file, 'utf8'), ciphertext);
  blocked = false; now += 5001;
  assert.equal(await registry.save([current], false), true);
  assert.equal(registry.savedSessionCheckIncomplete, false);
  assert.equal(registry.failure, undefined);
  assert.equal(current.terminal.ui.inputText, live ? 'new_live_draft <- 99' : 'saved_draft <- 42');
  assert.equal(f.keys.read(f.file).sessions[0].terminal.ui.inputText, current.terminal.ui.inputText);
  if (!live) assert.equal(fs.readFileSync(f.file, 'utf8'), ciphertext, 'placeholder recovery preserves the original encrypted row');
});

for (const live of [false, true]) test(`queued ${live ? 'live input' : 'placeholder'} during replay recovery cannot restore stale input`, async t => {
  const f = fixture(t), original = session(); original.terminal.ui.inputText = 'old_saved_draft';
  const writer = f.create(); await writer.load(); await writer.save([original]);
  let blocked = true, release, started;
  const requested = new Promise(resolve => { started = resolve; });
  let now = Date.now(); const clock = Date.now; Date.now = () => now; t.after(() => { Date.now = clock; });
  const registry = new PersistentSessionStorage(f.file, async identity => {
    if (blocked) throw Object.assign(new Error('outage'), { code: 'ETIMEDOUT' });
    if (started) { const signal = started; started = undefined; await new Promise(resolve => { release = resolve; signal(); }); }
    return f.keys.readKey(identity);
  }, undefined, undefined, f.store);
  t.after(() => registry.dispose());
  const [placeholder] = await registry.load(false);
  blocked = false; now += 5001;
  const recovering = registry.save([placeholder]); await requested;
  const current = live ? structuredClone(placeholder) : placeholder;
  if (live) current.terminal.ui.inputText = 'typed_while_recovering';
  const queued = registry.save([current]); release();
  assert.equal(await recovering, true); assert.equal(await queued, true);
  assert.equal(f.keys.read(f.file).sessions[0].terminal.ui.inputText, live ? 'typed_while_recovering' : 'old_saved_draft');
});

test('replay recovery authenticates retained ciphertext before allowing a newer snapshot to replace it', async t => {
  const f = fixture(t), original = session();
  const writer = f.create(); await writer.load(); await writer.save([original]);
  const damaged = JSON.parse(fs.readFileSync(f.file)); damaged.sessions[0].tag = Buffer.alloc(16).toString('base64');
  fs.writeFileSync(f.file, JSON.stringify(damaged));
  let blocked = true, reads = 0, now = Date.now();
  const clock = Date.now; Date.now = () => now; t.after(() => { Date.now = clock; });
  const registry = new PersistentSessionStorage(f.file, async identity => {
    reads++;
    if (blocked) throw Object.assign(new Error('outage'), { code: 'ETIMEDOUT' });
    return f.keys.readKey(identity);
  }, undefined, undefined, f.store);
  t.after(() => registry.dispose());
  const [placeholder] = await registry.load(false);
  const current = structuredClone(placeholder); current.terminal.ui.inputText = 'new_input';
  blocked = false; now += 5001; await registry.save([current]);
  assert.equal(registry.savedSessionCheckIncomplete, true);
  assert.equal(registry.failure.stage, 'invalid');
  now += 5001; await registry.save([current]);
  assert.equal(reads, 2, 'failed ciphertext authentication pauses automatic recovery');
  assert.deepEqual(JSON.parse(fs.readFileSync(f.file)), damaged);
  assert.equal(current.terminal.ui.inputText, 'new_input');
});

test('startup registration bypasses pending replay work and only stores reconnect options', async t => {
  const { file, create } = fixture(t);
  const registry = create(), entry = session();
  registry.queue = new Promise(() => {});
  await registry.registerRuntime(entry.terminal.runtime, { ...entry.terminal.options, env: { SECRET: 'excluded' } });
  assert.equal(fs.existsSync(file), false);
  assertRuntimeOnly((await create().load())[0], entry);
});

test('failed startup registration stays retryable and rejects after disposal', async t => {
  const { store, create, memory } = fixture(t);
  const registry = create(), entry = session(), save = store.save;
  store.save = async () => { throw new Error('broker unavailable'); };
  await assert.rejects(registry.registerRuntime(entry.terminal.runtime, entry.terminal.options), /could not register/);
  assert.equal(memory.size, 0);
  store.save = save;
  registry.retry();
  await registry.registerRuntime(entry.terminal.runtime, entry.terminal.options);
  assert.equal(memory.size, 1);
  registry.dispose();
  await assert.rejects(registry.registerRuntime(entry.terminal.runtime, entry.terminal.options), /disposed/);
});

for (const failure of ["missing", "malformed", "not a file", "bad authentication tag"]) {
  test(`runtime memory recovers independently of ${failure} replay`, async t => {
    const { file, directory, keys, memory, create } = fixture(t);
    const entry = session();
    entry.terminal.ui.inputText = "unsent code";
    const original = create();
    assert.deepEqual(await original.load(), []);
    assert.equal(await original.save([entry]), true);
    original.dispose();
    const replay = keys.read(file).sessions[0];
    assert.deepEqual(replay.terminal.runtime, { sessionId: entry.terminal.runtime.sessionId, pid: process.pid });
    assert.equal(replay.terminal.options, undefined);
    assert.equal(replay.terminal.ui.inputText, "unsent code");
    assert.deepEqual(fs.readdirSync(directory).filter(name => !name.endsWith(".lock")), ["persistent-sessions.json"]);
    const credential = [...memory.values()][0].record;
    assert.deepEqual(credential.terminal.runtime, entry.terminal.runtime);
    assert.equal(credential.terminal.ui, undefined);
    assert.deepEqual(await create().load(), [entry]);
    if (failure === "missing") fs.unlinkSync(file);
    else if (failure === "malformed") fs.writeFileSync(file, "{broken");
    else if (failure === "not a file") { fs.unlinkSync(file); fs.mkdirSync(file); }
    else {
      const damaged = JSON.parse(fs.readFileSync(file, "utf8"));
      damaged.sessions[0].tag = Buffer.alloc(16, 0).toString("base64");
      fs.writeFileSync(file, JSON.stringify(damaged));
    }
    const restored = create();
    const records = await restored.load();
    assert.equal(records.length, 1);
    assertRuntimeOnly(records[0], entry);
    assert.equal(restored.savedSessionCheckIncomplete, failure !== 'missing');
    const another = session();
    await restored.save([...records, another]);
    restored.dispose();
    const again = await create().load();
    assert.equal(again.length, 2);
    assert.deepEqual(again.map(item => item.terminal.runtime), [entry.terminal.runtime, another.terminal.runtime]);
    if (failure === "malformed") assert.equal(fs.readFileSync(file, "utf8"), "{broken");
    if (failure === "not a file") assert.equal(fs.statSync(file).isDirectory(), true);
  });
}

test("old combined replay cannot substitute for runtime discovery", async t => {
  const { file, keys, store, memory } = fixture(t);
  const errors = [];
  const entry = session({ authToken: "a".repeat(64) });
  keys.seed(file, { sessions: [entry] });
  const original = fs.readFileSync(file);
  const registry = new PersistentSessionStorage(file, keys.readKey, message => errors.push(message), undefined, store);
  t.after(() => registry.dispose());
  assert.deepEqual(await registry.load(), []);
  assert.equal(errors.length, 1);
  assert.match(errors[0], /Start a new R Console/);
  assert.equal(memory.size, 0);
  await registry.save([]);
  assert.deepEqual(fs.readFileSync(file), original, "preserve unreadable legacy replay without copying credentials");
});

test("replay cannot reconnect once runtime credentials are gone", async t => {
  const { file, memory, create } = fixture(t);
  const entry = session();
  const registry = create();
  await registry.load();
  assert.equal(await registry.save([entry]), true);
  registry.dispose();
  memory.clear();
  const restored = create();
  assert.deepEqual(await restored.load(), []);
  assert.equal(await restored.save([]), true);
  assert.equal(fs.existsSync(file), true, "live unreadable replay is retained for retry");
});

test("runtime discovery and replay remain scoped to their original window", async t => {
  const { file, create } = fixture(t);
  const entry = session(), registry = create();
  await registry.load(); await registry.save([entry]); registry.dispose();
  const other = file + ".other";
  fs.copyFileSync(file, other);
  assert.deepEqual(await create(other).load(), []);
});

test("a replay encoding failure still registers the session in runtime memory", async t => {
  const { file, memory, create } = fixture(t);
  const entry = session();
  entry.terminal.ui.invalidCycle = entry.terminal.ui;
  const registry = create();
  await registry.load();
  assert.equal(await registry.save([entry]), false);
  assert.equal(fs.existsSync(file), false);
  assert.equal(memory.size, 1);
  registry.dispose();
  assertRuntimeOnly((await create().load())[0], entry);
});

test("duplicate identities are rejected before registering or replacing data", async t => {
  const { file, memory, create } = fixture(t);
  const registry = create(), entry = session();
  await registry.load();
  assert.equal(await registry.save([entry, structuredClone(entry)]), false);
  assert.equal(memory.size, 0);
  assert.equal(fs.existsSync(file), false);
});

test("disposing during session registration cannot write replay", async t => {
  const { file, store, create } = fixture(t);
  let release, started;
  const began = new Promise(resolve => { started = resolve; });
  store.save = () => { started(); return new Promise(resolve => { release = resolve; }); };
  const registry = create(); await registry.load();
  const save = registry.save([session()]); await began;
  registry.dispose(); release();
  assert.equal(await save, false);
  assert.equal(fs.existsSync(file), false);
});

test("a protocol upgrade retains memory-only sessions for authenticated shutdown without persisting their credentials", async t => {
  const { file, store, keys, create } = fixture(t);
  const entry = session(), original = create();
  await original.load(); await original.save([entry]); original.dispose();
  fs.unlinkSync(file);
  const { PersistentSessionStorage: UpgradedStorage } = loadSource("src/Runtime/sessions/persistentSessionRegistry.ts", {
    "../backend/backendProtocol": { BACKEND_PROTOCOL_VERSION: entry.terminal.runtime.protocolVersion + 1 },
  });
  const upgraded = new UpgradedStorage(file, keys.readKey, undefined, undefined, store);
  t.after(() => upgraded.dispose());
  assert.deepEqual(await upgraded.load(), []);
  assert.equal(upgraded.legacySessions.length, 1);
  assert.deepEqual(upgraded.legacySessions[0].terminal.runtime, entry.terminal.runtime);
  assert.equal(await upgraded.save([]), true);
  assert.equal(fs.existsSync(file), false);
  assert.deepEqual(await upgraded.load(), []);
  assert.equal(upgraded.legacySessions.length, 1, "dismissal and reload retain shutdown access");
  assert.equal(await upgraded.forgetLegacySession(upgraded.legacySessions[0]), true);
  assert.deepEqual(upgraded.legacySessions, []);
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
  await writer.load();
  await writer.save([first, second]);
  assert.equal(copies.length, 2);
  assert.ok(copies.every(key => key.equals(Buffer.alloc(32))));
  const runtimeKeys = [...keys.runtimes.values()].map(item => item.key);
  assert.notDeepEqual(runtimeKeys[0], runtimeKeys[1], "each session owns a different key");
  await writer.save([first, second]);
  assert.equal(copies.length, 4, "the next save cannot reuse either operation key");
  assert.deepEqual(await create().load(), [first, second]);
  assert.equal(copies.length, 6);
  const data = JSON.parse(fs.readFileSync(file));
  data.sessions[0].tag = Buffer.alloc(16).toString("base64");
  fs.writeFileSync(file, JSON.stringify(data));
  const restored = await create().load();
  assert.equal(restored.length, 2, "bad replay does not prevent runtime discovery");
  assert.equal(copies.length, 8);
  assert.ok(copies.every(key => key.equals(Buffer.alloc(32))), "failed decryption also clears its key");
});

test("credential-bearing records are rejected before they enter the save queue", async t => {
  const { create, memory, file, keys } = fixture(t);
  const registry = create(), entry = session();
  await registry.load(); await registry.save([entry]);
  const original = fs.readFileSync(file);
  const invalid = session({ authToken: "a".repeat(64) });
  assert.equal(await registry.save([invalid]), false);
  assert.equal(registry.scheduledSave, undefined);
  assert.equal(memory.size, 1);
  assert.deepEqual(fs.readFileSync(file), original);
  assert.equal(keys.read(file).sessions[0].terminal.runtime.authToken, undefined);
});

async function oldProcess(t) {
  const { spawn } = require('node:child_process');
  const { once } = require('node:events');
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  await once(child, 'spawn');
  const stop = async () => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    const exited = once(child, 'exit'); child.kill(); await exited;
  };
  t.after(stop);
  return { pid: child.pid, stop };
}

for (const protocolVersion of [2, 3]) {
  test(`production storage exposes protocol ${protocolVersion} shutdown and resumes replay after confirmed exit`, async t => {
    const { directory, file, memory, keys, create } = fixture(t);
    const process = await oldProcess(t), old = session({ protocolVersion, pid: process.pid });
    const original = JSON.stringify({ sessions: [old], metadata: 'original replay stays here' });
    fs.writeFileSync(file, original);
    let registry = create();
    assert.deepEqual(await registry.load(), []);
    assert.equal(registry.legacySessions.length, 1);
    assert.equal(registry.legacySessions[0].terminal.runtime.authToken, old.terminal.runtime.authToken);
    assert.equal(memory.size, 0, 'old records never enter runtime discovery');
    assert.equal(keys.runtimes.size, 0, 'no old runtime encryption key is requested');
    const current = session();
    assert.equal(await registry.save([current]), false);
    assert.equal(memory.size, 1, 'new sessions register independently while old cleanup is pending');
    assert.equal(fs.readFileSync(file, 'utf8'), original);
    registry.dispose(); registry = create();
    assertRuntimeOnly((await registry.load())[0], current);
    const selected = registry.legacySessions[0];
    assert.ok(selected, 'dismissal and reload retain shutdown access');
    assert.equal(await registry.forgetLegacySession(selected), false, 'failed shutdown cannot discard a running process');
    assert.equal(fs.readFileSync(file, 'utf8'), original);
    await process.stop();
    assert.equal(await registry.forgetLegacySession(selected), true);
    assert.equal(fs.existsSync(file), false);
    assert.equal(await registry.save([current]), true);
    assert.equal(JSON.parse(fs.readFileSync(file)).format, 'r-console-session-records');
    assert.doesNotMatch(fs.readFileSync(file, 'utf8'), /original replay stays here|authToken/);
    assert.deepEqual(await create().load(), [current]);
    assert.deepEqual(fs.readdirSync(directory).filter(name => !name.endsWith('.lock')), ['persistent-sessions.json']);
  });
}

test('partial shutdown preserves the complete original JSON until the remaining session exits', async t => {
  const { file, create } = fixture(t);
  const first = await oldProcess(t), second = await oldProcess(t);
  const original = JSON.stringify({ sessions: [session({ protocolVersion: 2, pid: first.pid }), session({ protocolVersion: 3, pid: second.pid })] });
  fs.writeFileSync(file, original);
  const registry = create(); await registry.load();
  const selected = registry.legacySessions[0];
  await first.stop();
  assert.equal(await registry.forgetLegacySession(selected), true);
  assert.equal(registry.legacySessions.length, 1);
  assert.equal(fs.readFileSync(file, 'utf8'), original);
  await second.stop();
  assert.equal(await registry.save([]), true, 'heartbeat cleans up sessions that exit independently');
  assert.equal(fs.existsSync(file), false);
});

for (const protocolVersion of [4, 99]) {
  test(`shutdown preserves mixed live protocol ${protocolVersion} records`, async t => {
    const { file, create } = fixture(t);
    const old = await oldProcess(t), compatible = await oldProcess(t);
    const original = JSON.stringify({ sessions: [session({ protocolVersion: 2, pid: old.pid }), session({ protocolVersion, pid: compatible.pid })] });
    fs.writeFileSync(file, original);
    const registry = create(); await registry.load();
    const selected = registry.legacySessions[0];
    await old.stop();
    assert.equal(await registry.forgetLegacySession(selected), true);
    assert.equal(await registry.save([]), false);
    assert.equal(fs.readFileSync(file, 'utf8'), original);
    await compatible.stop();
    assert.equal(await registry.save([]), true);
    assert.equal(fs.existsSync(file), false);
  });
}

test('already exited old sessions are removed on activation without reading keys or registering them', async t => {
  const { file, memory, keys, create } = fixture(t);
  const old = await oldProcess(t);
  fs.writeFileSync(file, JSON.stringify({ sessions: [session({ protocolVersion: 2, pid: old.pid })] }));
  await old.stop();
  const registry = create();
  assert.deepEqual(await registry.load(), []);
  assert.deepEqual(registry.legacySessions, []);
  assert.equal(fs.existsSync(file), false);
  assert.equal(memory.size, 0);
  assert.equal(keys.runtimes.size, 0);
  assert.equal(await registry.save([session()]), true);
});

test('cleanup detects external changes and retries only after rereading the original registry', async t => {
  const { file, create } = fixture(t);
  const old = await oldProcess(t);
  const original = JSON.stringify({ sessions: [session({ protocolVersion: 2, pid: old.pid })] });
  fs.writeFileSync(file, original);
  const registry = create(); await registry.load();
  const selected = registry.legacySessions[0];
  await old.stop();
  fs.writeFileSync(file, original + '\n');
  assert.equal(await registry.forgetLegacySession(selected), false);
  assert.equal(await registry.save([]), false);
  assert.equal(fs.readFileSync(file, 'utf8'), original + '\n');
  registry.retry();
  await registry.load();
  assert.equal(fs.existsSync(file), false);
  assert.equal(await registry.save([session()]), true);
});

test('production upgrade notice supports dismissal, failed shutdown, and retry through session management', async t => {
  const { file, create } = fixture(t);
  const old = await oldProcess(t);
  const original = JSON.stringify({ sessions: [session({ protocolVersion: 2, pid: old.pid })] });
  fs.writeFileSync(file, original);
  const registry = create(); await registry.load();
  const state = new Map(), warnings = [], errors = [];
  let answer = 'Cancel', fail = true, closed = 0;
  const { showLegacySessionNotice, manageLegacySessions } = loadSource('src/Terminal/rTerminal/legacySessionNotice.ts', {
    vscode: { window: {
      showWarningMessage: async message => { warnings.push(message); return answer; },
      showErrorMessage: async message => { errors.push(message); },
    } },
    '../../Runtime/sessions/legacySession': { closeLegacySession: async entry => {
      assert.equal(entry.terminal.runtime.pid, old.pid);
      if (fail) throw new Error('Shutdown failed');
      await old.stop(); closed++;
    } },
  });
  const memento = { get: (key, fallback) => state.get(key) ?? fallback, update: async (key, value) => { state.set(key, value); } };
  await showLegacySessionNotice(memento, registry);
  assert.equal(warnings.length, 1);
  assert.equal(fs.readFileSync(file, 'utf8'), original);
  const reloaded = create(); await reloaded.load();
  await showLegacySessionNotice(memento, reloaded);
  assert.equal(warnings.length, 1, 'dismissed notice stays dismissed after reload');
  answer = 'Close Old Session';
  await manageLegacySessions(reloaded);
  assert.equal(errors.length, 1);
  assert.equal(reloaded.legacySessions.length, 1);
  assert.equal(fs.readFileSync(file, 'utf8'), original);
  fail = false;
  await manageLegacySessions(reloaded);
  assert.equal(closed, 1);
  assert.equal(reloaded.legacySessions.length, 0);
  assert.equal(fs.existsSync(file), false);
});

test('production storage exposes decryptable older encrypted sessions without copying their credentials', async t => {
  const { file, keys, create, memory } = fixture(t);
  const process = await oldProcess(t), old = session({ protocolVersion: 3, pid: process.pid });
  keys.seed(file, { sessions: [old] });
  const ciphertext = JSON.parse(fs.readFileSync(file)).sessions[0];
  const registry = create();
  assert.deepEqual(await registry.load(), []);
  const selected = registry.legacySessions[0];
  assert.equal(selected.terminal.runtime.authToken, old.terminal.runtime.authToken);
  const current = session();
  assert.equal(await registry.save([current]), true);
  assert.equal(memory.size, 1);
  assert.deepEqual(JSON.parse(fs.readFileSync(file)).sessions.find(row => row.sessionId === old.terminal.runtime.sessionId), ciphertext);
  const reloaded = create();
  assert.deepEqual(await reloaded.load(), [current]);
  assert.equal(reloaded.legacySessions.length, 1);
  await process.stop();
  assert.equal(await reloaded.forgetLegacySession(reloaded.legacySessions[0] ?? selected), true);
  assert.equal(JSON.parse(fs.readFileSync(file)).sessions.length, 1, 'confirmed shutdown cleans up without another replay save');
  assert.deepEqual(await create().load(), [current]);
});

function historicalBootstrap(t, entry, contents = '{obsolete') {
  const file = path.join(os.tmpdir(), `r-console-session-${entry.terminal.runtime.sessionId}.json`);
  fs.writeFileSync(file, contents);
  t.after(() => fs.rmSync(file, { force: true, recursive: true }));
  return file;
}

test('confirmed partial shutdown deletes only its bootstrap and retains the registry until all sessions stop', async t => {
  const { file, create } = fixture(t);
  const first = await oldProcess(t), second = await oldProcess(t);
  const old = [session({ protocolVersion: 2, pid: first.pid }), session({ protocolVersion: 3, pid: second.pid })];
  const bootstraps = old.map(entry => historicalBootstrap(t, entry));
  const original = JSON.stringify({ sessions: old });
  fs.writeFileSync(file, original);
  const registry = create(); await registry.load();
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

test('activation removes leftover bootstrap and registry only for already exited sessions', async t => {
  const { file, create } = fixture(t);
  const process = await oldProcess(t), old = session({ protocolVersion: 2, pid: process.pid });
  const bootstrap = historicalBootstrap(t, old);
  fs.writeFileSync(file, JSON.stringify({ sessions: [old] }));
  await process.stop();
  await create().load();
  assert.equal(fs.existsSync(bootstrap), false);
  assert.equal(fs.existsSync(file), false);
});

test('failed bootstrap deletion retains the registry and retries cleanup after process exit', async t => {
  const { file, create } = fixture(t);
  const process = await oldProcess(t), old = session({ protocolVersion: 2, pid: process.pid });
  const bootstrap = historicalBootstrap(t, old), original = JSON.stringify({ sessions: [old] });
  fs.writeFileSync(file, original);
  const registry = create(); await registry.load();
  await process.stop();
  const unlink = fs.unlinkSync;
  fs.unlinkSync = target => {
    if (target === bootstrap) throw Object.assign(new Error('bootstrap locked'), { code: 'EACCES' });
    return unlink(target);
  };
  try {
    assert.equal(await registry.forgetLegacySession(old), false);
    assert.equal(await registry.save([]), false);
    assert.equal(fs.readFileSync(file, 'utf8'), original);
    assert.equal(fs.existsSync(bootstrap), true);
  } finally { fs.unlinkSync = unlink; }
  registry.retry();
  assert.equal(await registry.save([]), true);
  assert.equal(fs.existsSync(file), false);
  assert.equal(fs.existsSync(bootstrap), false);
});

test('bootstrap cleanup unlinks a symlink without reading or deleting its target', { skip: process.platform === 'win32' }, async t => {
  const { file, directory, create } = fixture(t);
  const process = await oldProcess(t), old = session({ protocolVersion: 2, pid: process.pid });
  const bootstrap = historicalBootstrap(t, old), target = path.join(directory, 'unrelated.txt');
  fs.writeFileSync(target, 'preserved'); fs.unlinkSync(bootstrap); fs.symlinkSync(target, bootstrap);
  fs.writeFileSync(file, JSON.stringify({ sessions: [old] }));
  await process.stop(); await create().load();
  assert.equal(fs.existsSync(bootstrap), false);
  assert.equal(fs.readFileSync(target, 'utf8'), 'preserved');
  assert.equal(fs.existsSync(file), false);
});

for (const protocolVersion of [2, 3]) {
  test(`starting a new console discards protocol ${protocolVersion} persistence while the old process continues`, async t => {
    const { file, create, keys } = fixture(t);
    const process = await oldProcess(t), old = session({ protocolVersion, pid: process.pid });
    const bootstrap = historicalBootstrap(t, old), original = JSON.stringify({ sessions: [old] });
    fs.writeFileSync(file, original);
    const registry = create(); await registry.load();
    assert.equal(fs.readFileSync(file, 'utf8'), original, 'declining closure preserves the old lifecycle');
    assert.equal(fs.existsSync(bootstrap), true);
    assert.equal(await registry.beginNewSession(), true);
    assert.equal(fs.existsSync(file), false);
    assert.equal(fs.existsSync(bootstrap), false);
    assert.deepEqual(registry.legacySessions, []);
    assert.equal(registry.hasLegacyPersistence, false);
    assert.doesNotThrow(() => global.process.kill(process.pid, 0), 'discarding persistence does not terminate R');
    const current = session(); current.terminal.ui.inputText = 'new lifecycle';
    assert.equal(await registry.save([current]), true);
    assert.deepEqual(await create().load(), [current]);
    assert.equal(keys.read(file).sessions.length, 1);
  });
}

test('new lifecycle discards remaining old sessions after a partial shutdown and clears unidentifiable old rows', async t => {
  const { file, create } = fixture(t);
  const first = await oldProcess(t), second = await oldProcess(t);
  const old = [session({ protocolVersion: 2, pid: first.pid }), session({ protocolVersion: 2, pid: second.pid })];
  const bootstraps = old.map(entry => historicalBootstrap(t, entry));
  const original = JSON.stringify({ sessions: [...old, null] }); fs.writeFileSync(file, original);
  const registry = create(); await registry.load();
  await first.stop(); assert.equal(await registry.forgetLegacySession(old[0]), true);
  assert.equal(fs.existsSync(bootstraps[0]), false);
  assert.equal(fs.readFileSync(file, 'utf8'), original);
  assert.equal(await registry.beginNewSession(), true);
  assert.equal(fs.existsSync(bootstraps[1]), false);
  assert.equal(fs.existsSync(file), false);
  assert.doesNotThrow(() => process.kill(second.pid, 0));
  assert.equal(await registry.save([session()]), true);
});

test('ordinary persistence heartbeat cleans up an old session that exits after shutdown was declined', async t => {
  const { file, create } = fixture(t);
  const oldProcessHandle = await oldProcess(t), old = session({ protocolVersion: 2, pid: oldProcessHandle.pid });
  const bootstrap = historicalBootstrap(t, old); fs.writeFileSync(file, JSON.stringify({ sessions: [old] }));
  const registry = create(); await registry.load();
  assert.equal(registry.hasLegacyPersistence, true);
  await oldProcessHandle.stop();
  assert.equal(registry.legacySessions.length, 0);
  assert.equal(registry.hasLegacyPersistence, true, 'exited old sessions still request cleanup');
  assert.equal(await registry.save([]), true);
  assert.equal(fs.existsSync(bootstrap), false);
  assert.equal(fs.existsSync(file), false);
  assert.equal(registry.hasLegacyPersistence, false);
});

test('a new console preserves current encrypted sessions while discarding incompatible ciphertext', async t => {
  const { file, keys, create } = fixture(t);
  const current = session(), registry = create();
  await registry.load(); await registry.save([current]);
  const replay = keys.read(file).sessions[0];
  const old = session({ protocolVersion: 3 }); const bootstrap = historicalBootstrap(t, old);
  keys.seed(file, { sessions: [replay, old] });
  const retained = JSON.parse(fs.readFileSync(file)).sessions[0];
  assert.deepEqual(await registry.load(), [current]);
  assert.equal(await registry.beginNewSession(), true);
  assert.deepEqual(JSON.parse(fs.readFileSync(file)).sessions, [retained], 'current replay remains byte-for-byte encrypted');
  assert.equal(fs.existsSync(bootstrap), false);
  const next = session();
  assert.equal(await registry.save([current, next]), true);
  assert.deepEqual(await create().load(), [current, next]);
});

test('new-lifecycle cleanup fails safely when obsolete files are locked or the registry changed externally', async t => {
  const { file, create } = fixture(t);
  const old = session({ protocolVersion: 2 }), bootstrap = historicalBootstrap(t, old);
  const original = JSON.stringify({ sessions: [old] }); fs.writeFileSync(file, original);
  const registry = create(); await registry.load();
  fs.writeFileSync(file, original + '\n');
  assert.equal(await registry.beginNewSession(), false);
  assert.equal(fs.readFileSync(file, 'utf8'), original + '\n');
  assert.equal(fs.existsSync(bootstrap), true);
  await registry.load();
  const unlink = fs.unlinkSync;
  fs.unlinkSync = target => { if (target === bootstrap) throw new Error('locked'); return unlink(target); };
  try { assert.equal(await registry.beginNewSession(), false); }
  finally { fs.unlinkSync = unlink; }
  assert.equal(fs.readFileSync(file, 'utf8'), original + '\n');
  assert.equal(await registry.beginNewSession(), true);
  assert.equal(fs.existsSync(file), false);
});

test('a new lifecycle discards replay identified by an incompatible runtime-memory session', async t => {
  const { file, keys, store, create } = fixture(t);
  const old = session(), original = create();
  await original.load(); await original.save([old]); original.dispose();
  const { PersistentSessionStorage: UpgradedStorage } = loadSource('src/Runtime/sessions/persistentSessionRegistry.ts', {
    '../backend/backendProtocol': { BACKEND_PROTOCOL_VERSION: 5 },
  });
  const registry = new UpgradedStorage(file, keys.readKey, undefined, undefined, store);
  t.after(() => registry.dispose());
  await registry.load();
  assert.equal(registry.legacySessions.length, 1);
  assert.equal(await registry.beginNewSession(), true);
  assert.equal(fs.existsSync(file), false);
  const current = session({ protocolVersion: 5 });
  assert.equal(await registry.save([current]), true);
  assert.equal(JSON.parse(fs.readFileSync(file)).sessions.length, 1);
});

test('legacy shutdown reports one cleanup error through production storage and preserves the file', async t => {
  const { file, keys, store } = fixture(t);
  const old = await oldProcess(t), entry = session({ protocolVersion: 2, pid: old.pid });
  const original = JSON.stringify({ sessions: [entry] });
  fs.writeFileSync(file, original);
  const errors = [];
  const { PersistentSessionStorage } = loadSource('src/Runtime/sessions/persistentSessionRegistry.ts', { fs: {
    ...fs, rmSync(target, options) {
      if (target === file) throw Object.assign(new Error('private path'), { code: 'EACCES' });
      return fs.rmSync(target, options);
    },
  } });
  const registry = new PersistentSessionStorage(file, keys.readKey, message => errors.push(message), undefined, store);
  t.after(() => registry.dispose()); await registry.load();
  const { manageLegacySessions } = loadSource('src/Terminal/rTerminal/legacySessionNotice.ts', {
    vscode: { window: { showWarningMessage: async () => 'Close Old Session', showErrorMessage: message => errors.push(message) } },
    '../../Runtime/sessions/legacySession': { closeLegacySession: old.stop },
  });
  await manageLegacySessions(registry);
  assert.equal(registry.legacySessions.length, 0, 'the old process was stopped');
  assert.equal(registry.hasPendingCleanup, true);
  assert.equal(errors.length, 1);
  assert.match(errors[0], /has stopped; saved-file cleanup is pending.*EACCES/);
  assert.doesNotMatch(errors[0], /Could not close|private path/);
  assert.equal(fs.readFileSync(file, 'utf8'), original);
  await registry.save([]);
  assert.equal(errors.length, 1, 'background persistence must remain paused and quiet');
});
