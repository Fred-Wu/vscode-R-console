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
