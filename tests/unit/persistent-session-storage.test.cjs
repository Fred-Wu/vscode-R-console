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
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "r-console-split-session-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const file = path.join(directory, "persistent-sessions.json");
  const credentialFile = file + ".credentials";
  const keys = registryKeys();
  const create = () => {
    const registry = new PersistentSessionStorage(file, keys.readKey);
    t.after(() => registry.dispose());
    return registry;
  };
  return { file, credentialFile, keys, create };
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
  test(`recover authenticated runtime independently of ${failure} replay`, async t => {
    const { file, credentialFile, keys, create } = fixture(t);
    const entry = session();
    entry.terminal.ui.inputText = "unsent code";
    const original = create();
    assert.deepEqual(await original.load(), []);
    assert.equal(await original.save([entry]), true);
    original.dispose();
    const replay = keys.read(file).sessions[0];
    assert.deepEqual(replay.terminal.runtime, { sessionId: entry.terminal.runtime.sessionId, pid: process.pid });
    assert.equal(replay.terminal.ui.inputText, "unsent code");
    const credential = keys.read(credentialFile).sessions[0];
    assert.deepEqual(credential.terminal.runtime, entry.terminal.runtime);
    assert.deepEqual(credential.terminal.options, entry.terminal.options);
    assert.equal(credential.terminal.ui, undefined);
    assert.equal(credential.terminalName, undefined);
    assert.equal(fs.readFileSync(credentialFile, "utf8").includes(entry.terminal.runtime.authToken), false);
    const healthy = create();
    assert.deepEqual(await healthy.load(), [entry]);
    healthy.dispose();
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
    // A broken replay must not prevent persisting a newly connected runtime.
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

test("migrate a combined encrypted record without losing its replay", async t => {
  const { file, credentialFile, keys, create } = fixture(t);
  const entry = session();
  keys.seed(file, { sessions: [entry] });
  const registry = create();
  assert.deepEqual(await registry.load(), [entry]);
  assert.equal(await registry.save([entry]), true);
  assert.equal(keys.read(file).sessions[0].terminal.runtime.authToken, undefined);
  assert.deepEqual(keys.read(credentialFile).sessions[0].terminal.runtime, entry.terminal.runtime);
  registry.dispose();
  assert.deepEqual(await create().load(), [entry]);
  fs.unlinkSync(file);
  assertRuntimeOnly((await create().load())[0], entry);
});

test("failed credential migration preserves the only existing authenticated reconnect record", async t => {
  const { file, credentialFile, keys, create } = fixture(t);
  const entry = session();
  keys.seed(file, { sessions: [entry] });
  fs.mkdirSync(credentialFile);
  const registry = create();
  assert.deepEqual(await registry.load(), [entry]);
  assert.equal(await registry.save([entry]), false);
  assert.deepEqual(keys.read(file).sessions, [entry]);
  assert.equal(fs.statSync(credentialFile).isDirectory(), true);
});

for (const failure of ["missing", "wrong key", "copied replay"]) {
  test(`split replay cannot reconnect without valid independent credentials (${failure})`, async t => {
    const { file, credentialFile, keys, create } = fixture(t);
    const entry = session();
    const registry = create();
    await registry.load();
    assert.equal(await registry.save([entry]), true);
    registry.dispose();
    if (failure === "missing") fs.unlinkSync(credentialFile);
    else if (failure === "wrong key") keys.runtimes.get(`${entry.terminal.runtime.sessionId}:${process.pid}`).key = Buffer.alloc(32, 7);
    else fs.copyFileSync(file, credentialFile);
    const restored = create();
    assert.deepEqual(await restored.load(), []);
    assert.equal(await restored.save([]), true);
    assert.equal(fs.existsSync(file), true, "unreadable authenticated replay is retained");
  });
}

test("closing sessions removes both independent records", async t => {
  const { file, credentialFile, create } = fixture(t);
  const first = session(), second = session();
  const registry = create();
  await registry.load();
  assert.equal(await registry.save([first, second]), true);
  assert.equal(await registry.save([second]), true);
  assert.deepEqual(await create().load(), [second]);
  assert.equal(await registry.save([]), true);
  assert.equal(fs.existsSync(file), false);
  assert.equal(fs.existsSync(credentialFile), false);
});

test("a replay encoding failure cannot prevent the independent credential save", async t => {
  const { file, credentialFile, keys, create } = fixture(t);
  const entry = session();
  entry.terminal.ui.invalidCycle = entry.terminal.ui;
  const registry = create();
  await registry.load();
  assert.equal(await registry.save([entry]), false);
  assert.equal(fs.existsSync(file), false);
  assert.deepEqual(keys.read(credentialFile).sessions[0].terminal.runtime, entry.terminal.runtime);
  registry.dispose();
  assertRuntimeOnly((await create().load())[0], entry);
});
