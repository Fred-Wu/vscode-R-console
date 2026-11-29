const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const loadSource = require("../helpers/load-source.cjs");
const { registryKeys } = require("../helpers/registry-keys.cjs");
const { session } = require("../helpers/persistent-session.cjs");
const { PersistentSessionStorage } = loadSource("src/Runtime/persistentSessionRegistry.ts");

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
    const registry = new PersistentSessionStorage(filePath, keys.readKey, undefined, undefined, undefined, store);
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

test("combined encrypted records migrate to runtime memory before credentials leave replay", async t => {
  const { file, keys, create, memory } = fixture(t);
  const entry = session();
  keys.seed(file, { sessions: [entry] });
  const registry = create();
  assert.deepEqual(await registry.load(), [entry]);
  assert.equal(await registry.save([entry]), true);
  assert.equal(memory.size, 1);
  assert.equal(keys.read(file).sessions[0].terminal.runtime.authToken, undefined);
  registry.dispose();
  assert.deepEqual(await create().load(), [entry]);
  fs.unlinkSync(file);
  assertRuntimeOnly((await create().load())[0], entry);
});

test("an older or unavailable broker preserves the last authenticated combined record", async t => {
  const { file, keys, create, store } = fixture(t);
  const entry = session();
  keys.seed(file, { sessions: [entry] });
  store.save = async () => { throw new Error("No memory record support"); };
  const registry = create();
  assert.deepEqual(await registry.load(), [entry]);
  assert.equal(await registry.save([entry]), false);
  assert.deepEqual(keys.read(file).sessions, [entry]);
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

test("a replay encoding failure still retains credentials in runtime memory", async t => {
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

test("disposing while credentials register cannot write replay", async t => {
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
  const { PersistentSessionStorage: UpgradedStorage } = loadSource("src/Runtime/persistentSessionRegistry.ts", {
    "./backendProtocol": { BACKEND_PROTOCOL_VERSION: entry.terminal.runtime.protocolVersion + 1 },
  });
  const secrets = { get: async () => undefined, store: async () => assert.fail("runtime credentials must stay in memory"), delete: async () => {} };
  const upgraded = new UpgradedStorage(file, keys.readKey, undefined, secrets, undefined, store);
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
