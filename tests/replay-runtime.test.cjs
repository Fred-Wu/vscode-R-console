const assert = require('node:assert/strict');
const childProcess = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { test } = require('node:test');
const loadSource = require('./helpers/load-source.cjs');
const { session, trackReplayCreation } = require('./helpers/persistent-session.cjs');

test('Windows saves four real runtimes through one batch helper and restores every replay', {
  skip: process.platform !== 'win32', timeout: 60000,
}, async t => {
  const { RustSidecarRuntimeBackend, getBundledRustSidecarPath } = loadSource('src/Runtime/backend/runtimeBackend.ts');
  const { readSessionRegistryKey } = require('./helpers/runtime-reader.cjs');
  const { BACKEND_PROTOCOL_VERSION } = loadSource('src/Runtime/backend/backendProtocol.ts');
  const launches = [];
  const { PersistentSessionStorage } = loadSource('src/Runtime/sessions/persistentSessionRegistry.ts', {
    child_process: { ...childProcess,
      spawn(executable, args, options) {
        const child = childProcess.spawn(executable, args, options);
        const closed = new Promise(resolve => child.once('close', resolve));
        launches.push({ executable, args, child, closed });
        return child;
      },
      execFile(...args) { launches.push({ executable: args[0], args: args[1] }); return childProcess.execFile(...args); },
    },
  });
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'r-console-replay-batch-'));
  const binary = getBundledRustSidecarPath(path.resolve(__dirname, '..'));
  const file = path.join(directory, `persistent-sessions-v${BACKEND_PROTOCOL_VERSION}.json`);
  const messages = [];
  const readKey = identity => readSessionRegistryKey(identity, binary);
  const storage = new PersistentSessionStorage(file, readKey, message => messages.push(message), binary, undefined, undefined, true);
  const created = trackReplayCreation(t, storage);
  const reader = new PersistentSessionStorage(file, readKey, message => messages.push(message), binary);
  const backend = new RustSidecarRuntimeBackend(binary), runtimes = [];
  t.after(async () => {
    storage.dispose(); reader.dispose();
    await Promise.all(runtimes.map(async ({ handle }) => {
      const pid = backend.getPid(handle);
      try { await backend.closeAndWait(handle); }
      catch {
        backend.close(handle);
        if (pid) { try { process.kill(pid, 'SIGKILL'); } catch {} }
      }
      finally { backend.detach(handle); }
    }));
    await fs.promises.rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  const rHome = childProcess.execFileSync(process.env.R_TEST_EXECUTABLE || 'R', ['RHOME'], { encoding: 'utf8' }).trim();
  const options = { rPath: path.join(rHome, 'bin', 'R.exe'), rArgs: ['--vanilla', '--quiet'], bracketedPaste: true, cwd: directory };
  for (let index = 0; index < 4; index++) {
    const handle = backend.start([options.rPath, ...options.rArgs], {
      cwd: directory, env: { ...process.env, R_HOME: rHome },
      registerRuntime: (runtime, deadline) => storage.registerRuntime(runtime, options, deadline),
    });
    const runtime = { handle, ready: false, failure: undefined };
    runtimes.push(runtime);
    backend.attach(handle, {
      onError: error => { runtime.failure = error; },
      onControl: event => {
        if ((event.type === 'prompt' && event.kind === 'main') ||
            (event.type === 'session-state' && event.wait.kind === 'top-level')) runtime.ready = true;
      },
    });
  }
  const startupDeadline = Date.now() + 30000;
  while (!runtimes.every(runtime => runtime.ready && backend.canUseSessionCommands(runtime.handle))) {
    const failed = runtimes.find(runtime => runtime.failure);
    if (failed) throw failed.failure;
    assert.ok(Date.now() < startupDeadline, 'all four real runtimes must become ready');
    await delay(20, undefined, { signal: t.signal });
  }
  const records = runtimes.map(({ handle }, index) => {
    const record = session(backend.getReconnectInfo(handle));
    record.terminal.options = options;
    record.terminal.ui.replay.lines = [`distinct replay for runtime ${index}`];
    return record;
  });
  assert.equal(new Set(records.map(record => record.terminal.runtime.pid)).size, 4);
  const files = records.map(record => storage.replay.filePath(record.terminal.runtime));
  await created();
  const initial = files.map(file => fs.statSync(file));
  assert.ok(initial.every(stat => stat.size === 0));
  const beforeSave = launches.length;
  assert.equal(await storage.save(records), true, messages.join('\n'));
  const saveLaunches = launches.slice(beforeSave);
  assert.equal(saveLaunches.length, 1, 'the complete batch uses exactly one native launch');
  assert.equal(saveLaunches[0].executable, binary);
  assert.deepEqual(saveLaunches[0].args, ['--replay-keys']);
  await saveLaunches[0].closed;
  assert.ok(saveLaunches[0].child.exitCode !== null || saveLaunches[0].child.signalCode !== null);
  assert.deepEqual(fs.readdirSync(directory).sort(), files.map(file => path.basename(file)).sort());
  for (const [index, file] of files.entries()) {
    assert.equal(fs.statSync(file).ino, initial[index].ino, 'saving reuses the empty file');
    const encrypted = fs.readFileSync(file, 'utf8');
    assert.ok(encrypted.length > 0);
    assert.ok(!encrypted.includes(records[index].terminal.ui.replay.lines[0]));
    assert.ok(!encrypted.includes(records[index].terminal.runtime.sessionId));
  }
  const discovered = await reader.discover();
  assert.equal(discovered.length, 4);
  for (const entry of discovered) {
    const expected = records.find(record => record.terminal.runtime.sessionId === entry.terminal.runtime.sessionId);
    assert.deepEqual((await reader.restoreReplay(entry)).terminal.ui.replay, expected.terminal.ui.replay);
  }
  assert.deepEqual(messages, []);
});
