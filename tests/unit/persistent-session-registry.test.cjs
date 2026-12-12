const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const loadSource = require("../helpers/load-source.cjs");
const legacyRegistry = (mocks = {}, define = {}) => loadSource('src/Runtime/sessions/persistentSessionRegistry.ts', mocks, define);
const { registryKeys } = require("../helpers/registry-keys.cjs");
const { session } = require("../helpers/persistent-session.cjs");
const { PersistentSessionRegistry, getPersistentSessionRegistryPath } = legacyRegistry();

for (const plaintext of [false, true]) {
  test(`too many ${plaintext ? "plaintext" : "encrypted"} records preserve the original without key reads`, async t => {
    const { registry, file } = fixture(t, { sessions: Array.from({ length: 257 }, () => session()) }, { plaintext });
    const original = fs.readFileSync(file, "utf8");
    await registry.prepare();
    assert.equal(await registry.cleanup(), false);
    assert.equal(fs.readFileSync(file, "utf8"), original);
  });
}

test("oversized files are rejected before reading their contents and cannot be overwritten", async t => {
  const { registry, file, errors } = fixture(t, { sessions: [] });
  fs.truncateSync(file, 64 * 1024 * 1024 + 1);
  const before = fs.statSync(file);
  await registry.prepare();
  assert.equal(await registry.cleanup(), false);
  assert.equal(fs.statSync(file).size, before.size);
  assert.equal(fs.statSync(file).mtimeMs, before.mtimeMs);
  assert.equal(errors.length, 1);
});

test("a growing file is bounded even when its initial stat is below the size limit", async t => {
  const { file } = fixture(t, { sessions: [] });
  fs.truncateSync(file, 64 * 1024 * 1024 + 1);
  let closed = false, readBytes = 0;
  const { PersistentSessionRegistry: Registry } = legacyRegistry({
    fs: { ...fs, promises: { ...fs.promises, open: async (...args) => {
      const handle = await fs.promises.open(...args);
      return {
        stat: async () => ({ isFile: () => true, size: 64 }),
        createReadStream: options => {
          const stream = handle.createReadStream(options);
          stream.on("data", chunk => { readBytes += chunk.length; });
          return stream;
        },
        close: async () => { closed = true; await handle.close(); },
      };
    } } },
  });
  const registry = new Registry(file);
  t.after(() => registry.dispose());
  await registry.prepare();
  assert.equal(closed, true);
  assert.equal(readBytes, 64 * 1024 * 1024 + 1);
  assert.equal(await registry.cleanup(), false);
});

function fixture(t, content, { plaintext = false } = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "rconsole-upgrade-test-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const file = path.join(directory, "persistent-sessions.json");
  const keys = registryKeys();
  if (typeof content === "string" || plaintext || content.format) {
    fs.writeFileSync(file, typeof content === "string" ? content : JSON.stringify(content));
  } else keys.seed(file, content);
  const errors = [];
  const registry = new PersistentSessionRegistry(file, error => errors.push(error));
  t.after(() => registry.dispose());
  return { file, registry, read: () => keys.read(file), keys, errors };
}

test("workspace replay path uses the backend protocol version", async () => {
  const storagePath = path.join(os.tmpdir(), "workspace-storage");
  assert.equal(await getPersistentSessionRegistryPath({ storageUri: { fsPath: storagePath } }),
    path.join(storagePath, `persistent-sessions-v${loadSource("src/Runtime/backend/backendProtocol.ts").BACKEND_PROTOCOL_VERSION}.json`));
});

function shutdownRecord(entry) {
  const { sessionId, pid, port, protocolVersion } = entry.terminal.runtime;
  return { terminalName: entry.terminalName, terminal: { options: { cwd: entry.terminal.options.cwd }, runtime: { sessionId, pid, port, protocolVersion } } };
}

for (const protocolVersion of [2, 3]) {
  test(`protocol ${protocolVersion} plaintext stays available for shutdown without migration`, async t => {
    const old = session({ protocolVersion });
    const { registry, file, keys } = fixture(t, { sessions: [old] }, { plaintext: true });
    const original = fs.readFileSync(file);
    await registry.prepare();
    assert.deepEqual(registry.legacySessions, [shutdownRecord(old)]);
    assert.equal(keys.runtimes.size, 0, "cleanup never requests the old runtime key");
    assert.equal(await registry.cleanup(), true);
    assert.equal(await registry.forgetLegacySession(registry.legacySessions[0]), false, "live sessions cannot be forgotten");
    assert.deepEqual(fs.readFileSync(file), original);
    const reload = new PersistentSessionRegistry(file);
    t.after(() => reload.dispose());
    await reload.prepare();
    assert.deepEqual(reload.legacySessions, [shutdownRecord(old)]);
    assert.deepEqual(fs.readFileSync(file), original);
  });
}

for (const protocolVersion of [undefined, 1]) {
  test(`unsupported protocol ${protocolVersion} is never manageable while its live historical file is preserved`, async t => {
    const unsupported = session({ protocolVersion: 1 });
    if (protocolVersion === undefined) delete unsupported.terminal.runtime.protocolVersion;
    const { registry, file } = fixture(t, { sessions: [unsupported] }, { plaintext: true });
    const original = fs.readFileSync(file);
    await registry.prepare();
    assert.deepEqual(registry.legacySessions, []);
    assert.equal(await registry.forgetLegacySession(unsupported), false);
    assert.equal(await registry.cleanup(), true);
    assert.deepEqual(fs.readFileSync(file), original);
  });
}

for (const other of [session(), session({ protocolVersion: 99 }), null, session({ protocolVersion: 2, authToken: "bad" })]) {
  test(`mixed plaintext preserves unclosed or unidentifiable records: ${other?.terminal.runtime.protocolVersion ?? "unknown"}`, async t => {
    const old = session({ protocolVersion: 2 });
    const { registry, file } = fixture(t, { sessions: [old, other] }, { plaintext: true });
    const original = fs.readFileSync(file);
    await registry.prepare();
    const expected = [shutdownRecord(old)];
    if (other?.terminal.runtime.authToken === "bad") expected.push(shutdownRecord(other));
    assert.deepEqual(registry.legacySessions, expected, "invalid credentials cannot hide a known historical identity");
    assert.equal(await registry.cleanup(), true);
    assert.deepEqual(fs.readFileSync(file), original);
  });
}

for (const pid of [undefined, -1]) {
  test(`an unidentifiable plaintext row prevents deletion (${pid})`, async t => {
    const old = session({ protocolVersion: 2, pid });
    if (pid === undefined) delete old.terminal.runtime.pid;
    delete old.terminal.ui.backendChildPid;
    const { registry, file } = fixture(t, { sessions: [old] }, { plaintext: true });
    const original = fs.readFileSync(file);
    await registry.prepare();
    assert.deepEqual(registry.legacySessions, []);
    assert.equal(await registry.cleanup(), true);
    assert.deepEqual(fs.readFileSync(file), original);
  });
}

test("failed historical deletion preserves the file until explicit cleanup retry", async t => {
  const { registry, file } = fixture(t, { sessions: [] }, { plaintext: true });
  const original = fs.readFileSync(file), unlink = fs.promises.unlink;
  fs.promises.unlink = async target => { if (target === file) throw Object.assign(Error('denied'), { code: 'EACCES' }); return unlink(target); };
  try { await registry.prepare(); assert.equal(await registry.cleanup(), false); }
  finally { fs.promises.unlink = unlink; }
  assert.deepEqual(fs.readFileSync(file), original);
  registry.retry();
  assert.equal(await registry.cleanup(), true);
  assert.equal(fs.existsSync(file), false);
});

for (const content of ['{"sessions":', '{"futureSchema":true}']) {
  test(`unreadable registry schema is not overwritten: ${content}`, async t => {
    const { registry, file } = fixture(t, content);
    await registry.prepare();
    assert.equal(await registry.cleanup(), false);
    assert.equal(fs.readFileSync(file, "utf8"), content);
  });
}

test("old replay restores history with empty input until the live runtime supplies its prompt", t => {
  const { createTerminal, runtime } = require("../helpers/submission-terminal.cjs");
  const { terminal, commands } = createTerminal();
  const ui = session().terminal.ui;
  ui.inputText = "DO_NOT_EXECUTE()";
  ui.inputCursorPosition = 7;
  ui.mode = "reply"; ui.promptKind = "reply"; ui.replyPromptText = "Old question: ";
  ui.replay.lines = ["R> 1 + 1", "[1] 2"];
  ui.replay.finalRow = ui.replay.cursorRow = 1;
  terminal.terminalState = terminal.createReplayTerminal();
  terminal.applyPersistedUiSnapshot(ui);
  t.after(() => terminal.terminalState.dispose());
  assert.equal(terminal.inputState.text, "");
  assert.equal(terminal.inputState.cursorPosition, 0);
  assert.equal(terminal.mode, "starting");
  assert.equal(terminal.promptReady, false);
  assert.equal(terminal.replyPromptText, "");
  assert.match(terminal.buildTerminalReplay().lines.join("\n"), /R> 1 \+ 1\n\[1\] 2/);
  runtime.handleRuntimeControl(terminal.runtimeHostAdapter, {
    type: "session-state", busy: false, wait: { kind: "top-level", prompt: "main" },
  });
  assert.equal(terminal.mode, "ready");
  assert.equal(terminal.promptReady, true);
  assert.equal(terminal.promptKind, "main");
  assert.deepEqual(commands, []);
});

for (const order of ["valid-first", "invalid-first", "both-valid"]) {
  test(`duplicate encrypted identities preserve the entire registry (${order})`, async t => {
    const entry = session();
    const { registry, file } = fixture(t, { sessions: [entry] });
    const data = JSON.parse(fs.readFileSync(file, "utf8"));
    const duplicate = { ...data.sessions[0] };
    if (order !== "both-valid") duplicate.tag = Buffer.alloc(16).toString("base64");
    data.sessions = order === "invalid-first" ? [duplicate, ...data.sessions] : [...data.sessions, duplicate];
    const original = JSON.stringify(data);
    fs.writeFileSync(file, original);
    await registry.prepare();
    assert.equal(await registry.cleanup(), false);
    assert.equal(fs.readFileSync(file, "utf8"), original);
  });
}
