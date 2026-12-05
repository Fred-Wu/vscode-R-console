const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { fork, spawn } = require("node:child_process");
const { once } = require("node:events");
const { test } = require("node:test");
const loadSource = require("../helpers/load-source.cjs");
const { session } = require("../helpers/persistent-session.cjs");
const { PersistentSessionRegistry } = loadSource("src/Runtime/sessions/persistentSessionRegistry.ts");

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "rconsole-registry-lock-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const file = path.join(root, "sessions.json");
  const registry = new PersistentSessionRegistry(file, async () => Buffer.alloc(32, 7));
  t.after(() => registry.dispose());
  return { root, file, registry };
}
function waitMessage(child, type) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => finish(new Error(`No ${type} message`)), 10000);
    const message = value => {
      if (value.type === "error") finish(new Error(value.error));
      else if (value.type === type) finish(undefined, value);
    };
    const exit = () => finish(new Error("Writer exited before replying"));
    function finish(error, value) {
      clearTimeout(timer); child.off("message", message); child.off("exit", exit);
      if (error) reject(error); else resolve(value);
    }
    child.on("message", message); child.once("exit", exit);
  });
}
function worker(t, file, gate = "") {
  const child = fork(path.resolve(__dirname, "../helpers/registry-writer.cjs"), [file, gate],
    { stdio: ["ignore", "ignore", "inherit", "ipc"] });
  t.after(async () => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    const exited = once(child, "exit"); child.kill(); await exited;
  });
  return child;
}

test("simultaneous registry writers cannot pass verification and overwrite each other", async t => {
  const { file, root, registry } = fixture(t);
  const base = session(), first = session(), second = session();
  await registry.prepare(); assert.equal(await registry.save([base]), true);
  const gate = path.join(root, "release");
  const a = worker(t, file, gate), b = worker(t, file);
  for (const child of [a, b]) {
    const loaded = waitMessage(child, "loaded"); child.send({ type: "load" }); await loaded;
  }
  const locked = waitMessage(a, "locked"), savedA = waitMessage(a, "saved");
  a.send({ type: "save", record: first }); await locked;
  const savedB = waitMessage(b, "saved"); b.send({ type: "save", record: second });
  const attempted = await savedB;
  fs.writeFileSync(gate, "");
  assert.equal((await savedA).saved, true);
  assert.equal(attempted.saved, false, "the competing writer must fail while the first owns the critical section");
  assert.deepEqual((await Promise.all([base, first].map(entry => registry.load(entry.terminal.runtime)))).flat(), [base, first]);
  const reloaded = waitMessage(b, "loaded"); b.send({ type: "load" }); await reloaded;
  const retried = waitMessage(b, "saved"); b.send({ type: "save", record: second });
  assert.equal((await retried).saved, true);
  assert.deepEqual((await Promise.all([base, first, second].map(entry => registry.load(entry.terminal.runtime)))).flat(), [base, first, second]);
});

for (const release of ["parent exit", "helper exit"]) {
  test(`registry lock recovers after abrupt ${release}`, async t => {
    const { file, root, registry } = fixture(t);
    const base = session(); await registry.prepare(); await registry.save([base]);
    let child;
    if (release === "parent exit") {
      child = worker(t, file, path.join(root, "unreleased"));
      const loaded = waitMessage(child, "loaded"); child.send({ type: "load" }); await loaded;
      const locked = waitMessage(child, "locked"); child.send({ type: "save", record: session() }); await locked;
    } else {
      const helper = path.resolve(__dirname, "../../bundled/bin", process.platform === "win32" ? "R_CONSOLE_HOST.exe" : "R_CONSOLE_HOST");
      child = spawn(helper, ["--lock-session-registry", file + ".lock"], { stdio: ["pipe", "pipe", "ignore"] });
      t.after(() => child.kill());
      await once(child.stdout, "data");
    }
    const exited = once(child, "exit"); child.kill("SIGKILL"); await exited;
    const deadline = Date.now() + 3000;
    while (!await registry.save([base])) {
      assert.ok(Date.now() < deadline, "the OS must release the abandoned lock");
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.deepEqual(await registry.load(base.terminal.runtime), [base]);
  });
}

for (const outcome of ['saved', 'disk full', 'lock lost']) test(`async replay write preserves the registry: ${outcome}`, async t => {
  const { file, root, registry } = fixture(t);
  const entry = session();
  await registry.prepare();
  assert.equal(await registry.save([entry]), true);
  const original = fs.readFileSync(file);
  let release, entered;
  const writing = new Promise(resolve => { entered = resolve; });
  const gate = new Promise(resolve => { release = resolve; });
  t.after(() => release());
  let helper;
  const childProcess = require('node:child_process');
  const api = loadSource('src/Runtime/sessions/persistentSessionRegistry.ts', { child_process: {
    ...childProcess, spawn(...args) { helper = childProcess.spawn(...args); return helper; },
  }, fs: {
    ...fs, promises: { ...fs.promises, async writeFile(target, ...args) {
      if (target.startsWith(file + '.') && target.endsWith('.tmp')) {
        entered(); await gate;
        if (outcome === 'disk full') throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
      }
      return fs.promises.writeFile(target, ...args);
    } },
  } });
  const messages = [];
  const writer = new api.PersistentSessionRegistry(file, async () => Buffer.alloc(32, 7), message => messages.push(message));
  t.after(() => writer.dispose());
  await writer.prepare();
  entry.terminal.ui.replay.lines.push('new output');
  const saving = writer.save([entry]);
  await writing;
  // The lock acquisition deadline must not expire during an asynchronous write.
  if (outcome === 'saved') await new Promise(resolve => setTimeout(resolve, 3100));
  assert.equal(await registry.save([session()]), false, 'the writer must hold the lock while disk IO is pending');
  assert.deepEqual(fs.readFileSync(file), original);
  if (outcome === 'lock lost') {
    const exited = once(helper, 'exit'); helper.kill(); await exited;
  }
  release();
  assert.equal(await saving, outcome === 'saved');
  if (outcome !== 'saved') {
    assert.deepEqual(fs.readFileSync(file), original);
    assert.match(messages.join('\n'), outcome === 'disk full' ? /ENOSPC/ : /could not lock/);
  } else assert.deepEqual(await writer.load(entry.terminal.runtime), [entry]);
  assert.equal(fs.readdirSync(root).some(name => name.endsWith('.tmp')), false);
});

for (const operation of ['replace', 'delete']) test(`losing the helper with a pending ${operation} cannot change a newer registry`, async t => {
  const { file, root, registry } = fixture(t);
  const entry = session();
  await registry.prepare();
  assert.equal(await registry.save([entry]), true);
  let helper, release, entered;
  const committing = new Promise(resolve => { entered = resolve; });
  const cp = require('node:child_process');
  const api = loadSource('src/Runtime/sessions/persistentSessionRegistry.ts', { child_process: {
    ...cp, spawn(...args) {
      helper = cp.spawn(...args);
      const end = helper.stdin.end.bind(helper.stdin);
      helper.stdin.end = command => {
        if (command) { release = () => end(command); entered(); return helper.stdin; }
        return end();
      };
      return helper;
    },
  }, fs: { ...fs, promises: { ...fs.promises,
    rename() { throw new Error('registry replacement must be owned by the lock helper'); },
    rm(target, ...args) {
      assert.notEqual(target, file, 'registry deletion must be owned by the lock helper');
      return fs.promises.rm(target, ...args);
    },
  } } });
  const writer = new api.PersistentSessionRegistry(file, async () => Buffer.alloc(32, 7));
  t.after(() => writer.dispose());
  await writer.prepare();
  const writing = writer.writeRegistryRows(operation === 'delete' ? [] : [...writer.encryptedRecords.values()]);
  const rejected = assert.rejects(writing, /could not lock/);
  await committing;
  const exited = once(helper, 'exit'); helper.kill(); await exited;
  await rejected;
  assert.equal(await registry.save([entry, session()]), true);
  const latest = fs.readFileSync(file);
  release();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(fs.readFileSync(file), latest);
  assert.equal(fs.readdirSync(root).some(name => name.endsWith('.tmp')), false);
});

test('native commit reports a filesystem failure without replacing the registry', async t => {
  const { file, registry } = fixture(t);
  await registry.prepare();
  assert.equal(await registry.save([session()]), true);
  const original = fs.readFileSync(file);
  await assert.rejects(registry.withFileLock(async () => file + '.missing'), { code: 'ENOENT' });
  assert.deepEqual(fs.readFileSync(file), original);
  assert.equal(await registry.save([session()]), true, 'a failed commit releases the lock');
});
