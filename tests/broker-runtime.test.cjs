const assert = require('node:assert/strict');
const cp = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { randomUUID } = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');
const { test } = require('node:test');
const loadSource = require('./helpers/load-source.cjs');
const { session } = require('./helpers/persistent-session.cjs');

test('Windows broker helpers consolidate real startup, discovery, reattachment and shutdown', {
  skip: process.platform !== 'win32', timeout: 180000,
}, async t => {
  const launches = [], messages = [], runtimes = [];
  const observed = { ...cp,
    spawn(executable, args, options) {
      const child = cp.spawn(executable, args, options);
      if (args[0]?.startsWith('--')) {
        // Replay saving may terminate its helper after the last key arrives.
        // A signalled child keeps a null exitCode even after close has fired.
        launches.push({ args, closed: new Promise(resolve => child.once('close', resolve)) });
      }
      return child;
    },
    execFile(...args) { launches.push({ args: args[1] }); return cp.execFile(...args); },
  };
  const { RustSidecarRuntimeBackend, getBundledRustSidecarPath } = loadSource('src/Runtime/backend/runtimeBackend.ts', { child_process: observed });
  const { PersistentSessionStorage } = loadSource('src/Runtime/sessions/persistentSessionRegistry.ts', { child_process: observed });
  const binary = getBundledRustSidecarPath(path.resolve(__dirname, '..'));
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'r-console-brokers-'));
  const file = path.join(directory, 'persistent-sessions-v4.json');
  const storage = new PersistentSessionStorage(file, undefined, message => messages.push(message), binary, undefined, undefined, true);
  const reader = new PersistentSessionStorage(file, undefined, message => messages.push(message), binary);
  const backend = new RustSidecarRuntimeBackend(binary);
  t.after(async () => {
    storage.dispose(); reader.dispose();
    await Promise.all(runtimes.map(async runtime => {
      const pid = backend.getPid(runtime.handle);
      try { await backend.closeAndWait(runtime.handle); }
      catch { if (pid) { try { process.kill(pid, 'SIGKILL'); } catch {} } }
      finally { backend.detach(runtime.handle); }
    }));
    await fs.promises.rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  const rHome = cp.execFileSync(process.env.R_TEST_EXECUTABLE || 'R', ['RHOME'], { encoding: 'utf8' }).trim();
  const options = { rPath: path.join(rHome, 'bin', 'R.exe'), rArgs: ['--vanilla', '--quiet'], bracketedPaste: true, cwd: directory };

  const nativeR = cp.spawn(options.rPath, options.rArgs, { env: { ...process.env, R_HOME: rHome }, stdio: ['pipe', 'ignore', 'ignore'], windowsHide: true });
  t.after(() => nativeR.kill());
  const sess = net.createServer(socket => socket.destroy());
  await new Promise((resolve, reject) => { sess.once('error', reject); sess.listen(`\\\\.\\pipe\\vscode-r-sess-${randomUUID()}`, resolve); });
  t.after(() => new Promise(resolve => sess.close(resolve)));
  assert.deepEqual(await reader.discover(), []);
  assert.equal(launches.length, 0, 'native R and an unrelated sess pipe must not launch discovery helpers');
  assert.deepEqual(messages, []);

  function attach(runtime) {
    runtime.ready = false; runtime.failure = undefined;
    backend.attach(runtime.handle, {
      onError: error => { runtime.failure = error; },
      onControl: event => {
        if ((event.type === 'prompt' && event.kind === 'main') ||
            (event.type === 'session-state' && event.wait.kind === 'top-level')) runtime.ready = true;
      },
    });
  }
  async function ready(selected = runtimes) {
    const deadline = Date.now() + 45000;
    while (!selected.every(runtime => runtime.ready && backend.canUseSessionCommands(runtime.handle))) {
      const failed = selected.find(runtime => runtime.failure); if (failed) throw failed.failure;
      assert.ok(Date.now() < deadline, 'runtimes must become ready');
      await delay(20, undefined, { signal: t.signal });
    }
  }
  async function start(count) {
    const before = launches.length;
    for (let index = 0; index < count; index++) {
      const runtime = { handle: backend.start([options.rPath, ...options.rArgs], {
        cwd: directory, env: { ...process.env, R_HOME: rHome }, registerRuntime: (info, deadline) => storage.registerRuntime(info, options, deadline),
      }) };
      runtimes.push(runtime); attach(runtime);
    }
    await ready();
    assert.equal(launches.length - before, count);
    assert.ok(launches.slice(before).every(launch => launch.args[0] === '--register-session'));
  }
  async function discover(count) {
    const before = launches.length, pending = reader.discover();
    assert.equal(reader.discover(), pending, 'Refresh shares an ongoing pass');
    const records = await pending;
    assert.equal(records.length, count);
    assert.equal(launches.length - before, 1);
    assert.deepEqual(launches[before].args, ['--discover-sessions']);
    return records;
  }
  await start(4);
  await t.test('cancelled stalled retrieval leaves the next healthy group free to use available native workers', { timeout: 10000 }, async t => {
    const silentInfo = { sessionId: randomUUID(), pid: process.pid };
    const sockets = new Set(), received = Promise.withResolvers();
    const silent = net.createServer(socket => {
      sockets.add(socket);
      socket.on('data', () => received.resolve());
      socket.on('close', () => sockets.delete(socket));
    });
    await new Promise((resolve, reject) => {
      silent.once('error', reject);
      silent.listen(`\\\\.\\pipe\\r-console-key-${silentInfo.sessionId}`, resolve);
    });
    const selected = reader.runtimeSelection('attach'), controller = new AbortController();
    const handles = [];
    t.after(() => {
      controller.abort();
      for (const handle of handles) { handle.credential.fill(0); handle.release(); }
      for (const socket of sockets) socket.destroy();
      return new Promise(resolve => silent.close(resolve));
    });
    const before = launches.length;
    const cancelled = assert.rejects(selected.prepare(silentInfo, controller.signal), { name: 'AbortError' });
    const healthy = runtimes.map(runtime => selected.prepare(backend.getReconnectInfo(runtime.handle)).then(handle => {
      handles.push(handle); return handle;
    }));
    const completed = Promise.all(healthy);
    // All four workers have started: one is blocked in native broker I/O.
    await Promise.all([received.promise, ...healthy.slice(0, 3)]);
    const started = performance.now();
    controller.abort(); await cancelled;
    await completed;
    assert.ok(performance.now() - started < 5000, 'the next group must not wait for the cancelled 15-second broker deadline');
    assert.equal(launches.length - before, 1, 'cancellation does not launch another helper');
  });
  await t.test('discovery retains healthy runtimes and continues to the next group after a silent broker times out', async t => {
    const healthy = runtimes.map(runtime => runtime.handle.sessionId).sort();
    // Discovery sorts pipe names. Put the silent broker with the first three live runtimes.
    const silentId = '00000000-0000-0000-0000-' + randomUUID().slice(-12);
    assert.ok(silentId < healthy[0]);
    const request = [];
    let receivedAt;
    const sockets = new Set();
    const silent = net.createServer(socket => {
      sockets.add(socket);
      socket.on('data', chunk => {
        receivedAt ??= performance.now();
        request.push(chunk);
      });
      socket.on('close', () => sockets.delete(socket));
    });
    await new Promise((resolve, reject) => {
      silent.once('error', reject);
      silent.listen(`\\\\.\\pipe\\r-console-key-${silentId}`, resolve);
    });
    t.after(() => {
      for (const socket of sockets) socket.destroy();
      return new Promise(resolve => silent.close(resolve));
    });
    const started = performance.now();
    const records = await discover(4);
    const finished = performance.now();
    assert.equal(Buffer.concat(request).subarray(0, 4).toString('ascii'), 'RCI1');
    assert.equal(reader.discovery.complete, false);
    assert.equal(reader.discovery.failure?.stage, 'timeout');
    const found = records.map(entry => entry.terminal.runtime.sessionId);
    assert.deepEqual(found.slice(0, 3).sort(), healthy.slice(0, 3), 'keep every responsive member of the first group');
    assert.equal(found[3], healthy[3], 'discover the runtime in the second group');
    assert.ok(finished - started >= 10000, 'the first group must receive its ten-second budget');
    assert.ok(finished - receivedAt < 15000, 'the healthy second group must finish without another full timeout');
  });
  await discover(4);
  assert.equal(reader.discovery.complete, true);
  await start(6); const discovered = await discover(10);

  const attached = reader.runtimeSelection('attach');
  const records = runtimes.map(({ handle }, index) => {
    const record = session(backend.getReconnectInfo(handle));
    record.terminal.options = options;
    record.terminal.ui.replay.lines = ['saved console output ' + index];
    return record;
  });
  assert.equal(await storage.save(records.slice(0, 5)), true);
  runtimes.forEach(runtime => backend.detach(runtime.handle));
  let before = launches.length;
  await Promise.all(runtimes.map(async (runtime, index) => {
    const entry = discovered.find(entry => entry.terminal.runtime.sessionId === runtime.handle.sessionId);
    const prepared = await reader.prepareReattachment(entry, undefined, attached);
    assert.deepEqual(prepared.entry.terminal.ui.replay.lines, index < 5 ? records[index].terminal.ui.replay.lines : []);
    runtime.handle = backend.reconnect(prepared.connection.info, prepared.connection);
    prepared.connection.credential.fill(0);
    attach(runtime);
    await ready([runtime]);
    await reader.clearReplay(prepared.entry);
    assert.equal(fs.statSync(reader.replay.filePath(prepared.connection.info)).size, 0);
  }));
  assert.equal(launches.length - before, 1);
  assert.deepEqual(launches[before].args, ['--session-requests', 'attach']);
  before = launches.length;
  await backend.closeAndWait(runtimes[0].handle);
  assert.equal(launches.length, before, 'attached shutdown uses its authenticated connection');
  const shutdown = reader.runtimeSelection('shutdown');
  await Promise.all(runtimes.slice(1).map(runtime => {
    backend.detach(runtime.handle);
    return backend.closeAndWait(runtime.handle, shutdown);
  }));
  assert.equal(launches.length - before, 1);
  assert.deepEqual(launches[before].args, ['--session-requests', 'shutdown']);
  await Promise.all(launches.map(({ closed }) => closed));
  assert.deepEqual(messages, []);
});
