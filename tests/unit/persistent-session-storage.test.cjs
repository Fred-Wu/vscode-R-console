const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const loadSource = require("../helpers/load-source.cjs");
const { registryKeys } = require("../helpers/registry-keys.cjs");
const { session } = require("../helpers/persistent-session.cjs");
const { PersistentSessionStorage } = loadSource("src/Runtime/sessions/persistentSessionRegistry.ts", {
  // These fixtures use Node PIDs to represent surviving R runtimes.
  "./legacySession": { inspectLegacySession: async () => ({ state: "verified" }) },
});

function fixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "r-console-memory-session-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const file = path.join(directory, "persistent-sessions.json");
  const keys = registryKeys(), memory = new Map();
  const store = {
    async load(scope) { return [...memory.values()].filter(row => row.scope === scope).map(row => row.record); },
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
  await assert.rejects(registry.registerRuntime(entry.terminal.runtime, entry.terminal.options), /broker unavailable/);
  assert.equal(memory.size, 0);
  store.save = save;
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
  assert.equal(await reloaded.save([current]), true);
  assert.equal(JSON.parse(fs.readFileSync(file)).sessions.length, 1);
  assert.deepEqual(await create().load(), [current]);
});

test('a stale old-session PID belonging to another executable permits cleanup without terminating that process', async t => {
  const { file, keys, store } = fixture(t);
  const { PersistentSessionStorage: NativeStorage, isProcessAlive } = loadSource('src/Runtime/sessions/persistentSessionRegistry.ts');
  const old = session({ protocolVersion: 2 });
  // Model PID reuse after reboot: this PID belongs to Node and the old bootstrap is absent.
  fs.writeFileSync(file, JSON.stringify({ sessions: [old] }));
  const registry = new NativeStorage(file, keys.readKey, undefined, undefined, store);
  t.after(() => registry.dispose());
  assert.deepEqual(await registry.load(), []);
  assert.equal(registry.legacySessions.length, 1, 'activation only checks PID liveness');
  assert.equal(fs.existsSync(file), true);
  assert.equal(await registry.forgetLegacySession(registry.legacySessions[0]), true, 'explicit cleanup inspects process identity');
  assert.equal(fs.existsSync(file), false);
  assert.equal(isProcessAlive(old.terminal.runtime.pid), true, 'the unrelated process survives cleanup');
  assert.equal(keys.runtimes.size, 0, 'cleanup does not request the old credential or encryption key');
  assert.equal(await registry.save([session()]), true);
});

for (const state of ['verified', 'unverified', 'lookup failure', 'unidentifiable']) {
  test(`blocked replay reports once and preserves runtime-only recovery (${state})`, async t => {
    const { file, keys, store } = fixture(t);
    let inspections = 0;
    const { PersistentSessionStorage: Storage } = loadSource('src/Runtime/sessions/persistentSessionRegistry.ts', {
      './legacySession': { inspectLegacySession: async () => {
        inspections++;
        if (state === 'lookup failure') throw new Error('lookup denied');
        return { state };
      } },
    });
    const original = JSON.stringify({ sessions: [state === 'unidentifiable' ? null : session({ protocolVersion: 2 })] });
    fs.writeFileSync(file, original);
    const messages = [], registry = new Storage(file, keys.readKey, message => messages.push(message), undefined, store);
    t.after(() => registry.dispose());
    await registry.load();
    assert.equal(await registry.save([]), false);
    assert.deepEqual(messages, [], 'no new replay has been requested yet');
    const current = session();
    current.terminal.ui.inputText = 'unsent <- 42';
    for (let n = 0; n < 3; n++) assert.equal(await registry.save([current]), false);
    assert.equal(inspections, 0, 'activation and heartbeats do not inspect old processes or contact them');
    assert.equal(messages.length, 1);
    assert.match(messages[0], /not saving console output or unsent input/);
    assert.match(messages[0], /Live sessions can still reconnect/);
    assert.match(messages[0], /Manage Persistent Sessions/);
    assert.equal(fs.readFileSync(file, 'utf8'), original);
    assertRuntimeOnly((await registry.load())[0], current);
    assert.equal(await registry.save([current]), false);
    assert.equal(messages.length, 1, 'refresh does not repeat the pending-cleanup notification');
  });
}

test('explicit cleanup retires only confirmed replaced sessions and restores replay saving once safe', async t => {
  const { file, keys, store } = fixture(t);
  const first = session({ protocolVersion: 2 }), second = session({ protocolVersion: 3 });
  const original = JSON.stringify({ sessions: [first, second] });
  fs.writeFileSync(file, original);
  let replaced = false;
  const { PersistentSessionStorage: Storage } = loadSource('src/Runtime/sessions/persistentSessionRegistry.ts', {
    './legacySession': { inspectLegacySession: async entry => ({ state:
      entry.terminal.runtime.sessionId === first.terminal.runtime.sessionId || replaced ? 'replaced' : 'unverified' }) },
  });
  const messages = [], registry = new Storage(file, keys.readKey, message => messages.push(message), undefined, store);
  t.after(() => registry.dispose());
  await registry.load();
  assert.equal(registry.legacySessions.length, 2);
  assert.equal(await registry.forgetLegacySession(registry.legacySessions[0]), true);
  assert.deepEqual(registry.legacySessions.map(entry => entry.terminal.runtime.sessionId), [second.terminal.runtime.sessionId]);
  const current = session();
  assert.equal(await registry.save([current]), false);
  assert.equal(messages.length, 1);
  assert.equal(fs.readFileSync(file, 'utf8'), original);
  replaced = true;
  assert.equal(await registry.forgetLegacySession(registry.legacySessions[0]), true);
  assert.deepEqual(registry.legacySessions, []);
  assert.equal(fs.existsSync(file), false);
  assert.equal(await registry.save([current]), true);
  assert.deepEqual(await registry.load(), [current]);
});

test('replacement detected during a close request permits forgetting without requiring the unrelated PID to exit', async t => {
  const { file, keys, store } = fixture(t);
  fs.writeFileSync(file, JSON.stringify({ sessions: [session({ protocolVersion: 2 })] }));
  let state = 'verified';
  const { PersistentSessionStorage: Storage } = loadSource('src/Runtime/sessions/persistentSessionRegistry.ts', {
    './legacySession': { inspectLegacySession: async () => ({ state }) },
  });
  const registry = new Storage(file, keys.readKey, undefined, undefined, store);
  t.after(() => registry.dispose());
  await registry.load();
  const selected = registry.legacySessions[0];
  state = 'replaced';
  assert.equal(await registry.forgetLegacySession(selected), true);
  assert.equal(fs.existsSync(file), false);
  assert.equal(await registry.save([session()]), true);
});

test('replacement evidence cannot discard live current-protocol records sharing the same PID', async t => {
  const { file, keys, store } = fixture(t);
  const { PersistentSessionStorage: NativeStorage } = loadSource('src/Runtime/sessions/persistentSessionRegistry.ts');
  const original = JSON.stringify({ sessions: [session({ protocolVersion: 2 }), session()] });
  fs.writeFileSync(file, original);
  const registry = new NativeStorage(file, keys.readKey, undefined, undefined, store);
  t.after(() => registry.dispose());
  await registry.load();
  assert.equal(await registry.forgetLegacySession(registry.legacySessions[0]), true);
  assert.deepEqual(registry.legacySessions, []);
  assert.equal(await registry.save([]), false);
  assert.equal(fs.readFileSync(file, 'utf8'), original);
});

test('changed registry content invalidates cached replacement evidence', async t => {
  const { file, keys, store } = fixture(t);
  const old = session({ protocolVersion: 2 });
  const original = JSON.stringify({ sessions: [old, null] });
  fs.writeFileSync(file, original);
  let state = 'replaced', calls = 0;
  const { PersistentSessionStorage: Storage } = loadSource('src/Runtime/sessions/persistentSessionRegistry.ts', {
    './legacySession': { inspectLegacySession: async () => { calls++; return { state }; } },
  });
  const registry = new Storage(file, keys.readKey, undefined, undefined, store);
  t.after(() => registry.dispose());
  await registry.load();
  assert.equal(await registry.forgetLegacySession(registry.legacySessions[0]), true);
  assert.deepEqual(registry.legacySessions, []);
  assert.equal(fs.readFileSync(file, 'utf8'), original, 'unknown rows still prevent cleanup');
  state = 'unverified';
  fs.writeFileSync(file, JSON.stringify({ sessions: [old] }));
  await registry.load();
  assert.equal(calls, 1, 'refresh performs no inspection');
  assert.equal(registry.legacySessions.length, 1);
  assert.equal(await registry.forgetLegacySession(registry.legacySessions[0]), false);
  assert.equal(calls, 2);
  assert.equal(await registry.save([]), false);
  assert.equal(fs.existsSync(file), true);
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
