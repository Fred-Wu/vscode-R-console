const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const net = require("node:net");
const os = require("node:os");
const { randomUUID } = require("node:crypto");
const { test } = require("node:test");
const loadSource = require("../helpers/load-source.cjs");
const { readSessionRegistryKey, sessionRegistryKeyEndpoints } = loadSource("src/Runtime/sessions/sessionRegistryKey.ts");

async function broker(t, respond, { api = { sessionRegistryKeyEndpoints }, index = 0,
  identity = { sessionId: randomUUID(), pid: process.pid } } = {}) {
  const endpoint = api.sessionRegistryKeyEndpoints(identity)[index];
  fs.mkdirSync(path.dirname(endpoint), { recursive: true, mode: 0o700 });
  const sockets = new Set();
  const server = net.createServer(socket => {
    sockets.add(socket);
    socket.on("error", () => {});
    socket.once("close", () => sockets.delete(socket));
    let bytes = Buffer.alloc(0);
    socket.on("data", chunk => {
      bytes = Buffer.concat([bytes, chunk]);
      if (bytes.length === 37) respond(socket, bytes);
    });
  });
  await new Promise((resolve, reject) => { server.once("error", reject); server.listen(endpoint, resolve); });
  fs.chmodSync(endpoint, 0o600);
  t.after(async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(endpoint, { force: true });
  });
  return { identity, endpoint };
}

// Exercise Linux's two candidates on every Unix CI host without depending on
// the runner's /run/user directory or leaving fixtures in its account home.
function linuxKeyLocations(t) {
  const parent = fs.realpathSync.native(fs.mkdtempSync("/tmp/rck-"));
  t.after(() => fs.rmSync(parent, { recursive: true, force: true }));
  const home = path.join(parent, "home"), runtime = path.join(parent, "runtime");
  for (const base of [home, runtime]) fs.mkdirSync(base, { mode: 0o700 });
  const api = loadSource("src/Runtime/sessions/sessionRegistryKey.ts", {
    os: { userInfo: () => ({ homedir: home }) },
    fs: { ...fs, realpathSync: { ...fs.realpathSync, native: file =>
      file === `/run/user/${process.getuid()}` ? runtime : fs.realpathSync.native(file) } },
  }, { "process.platform": '"linux"' });
  return { api, home, runtime };
}

function response(pid = process.pid, status = 0) {
  const bytes = Buffer.alloc(41, 42);
  bytes.write("RCK1");
  bytes.writeUInt32LE(pid, 4);
  bytes[8] = status;
  return bytes;
}

for (const scenario of ["runtime with unavailable home", "unsafe runtime", "missing runtime", "legacy home", "unsafe runtime child"]) {
  test(`Linux key discovery: ${scenario}`, { skip: process.platform === "win32" }, async t => {
    const parent = fs.realpathSync.native(fs.mkdtempSync("/tmp/rck-"));
    t.after(() => fs.rmSync(parent, { recursive: true, force: true }));
    const home = path.join(parent, "home"), runtime = path.join(parent, "runtime");
    for (const base of [home, runtime]) fs.mkdirSync(path.join(base, ".r-console"), { recursive: true, mode: 0o700 });
    if (scenario === "unsafe runtime") fs.chmodSync(runtime, 0o777);
    if (scenario === "unsafe runtime child") fs.chmodSync(path.join(runtime, ".r-console"), 0o755);
    const api = loadSource("src/Runtime/sessions/sessionRegistryKey.ts", {
      os: { userInfo: () => {
        if (scenario === "runtime with unavailable home") throw new Error("account home unavailable");
        return { homedir: home };
      } },
      fs: { ...fs, realpathSync: { ...fs.realpathSync, native: file => {
        if (file === `/run/user/${process.getuid()}`) {
          if (scenario === "missing runtime") throw Object.assign(new Error("missing"), { code: "ENOENT" });
          return runtime;
        }
        return fs.realpathSync.native(file);
      } } },
    }, { "process.platform": '"linux"' });
    const identity = { sessionId: randomUUID(), pid: process.pid };
    const selected = scenario === "runtime with unavailable home" ? runtime : home;
    const endpoint = path.join(selected, ".r-console", identity.sessionId.replace(/-/g, ""));
    const server = net.createServer(socket => {
      socket.on("error", () => {});
      socket.once("data", () => socket.end(response()));
    });
    await new Promise((resolve, reject) => { server.once("error", reject); server.listen(endpoint, resolve); });
    fs.chmodSync(endpoint, 0o600);
    try {
      assert.deepEqual(await api.readSessionRegistryKey(identity), Buffer.alloc(32, 42));
      if (scenario === "unsafe runtime") assert.equal(fs.statSync(runtime).mode & 0o777, 0o777);
      if (scenario === "unsafe runtime child") assert.equal(fs.statSync(path.join(runtime, ".r-console")).mode & 0o777, 0o755);
    } finally { await new Promise(resolve => server.close(resolve)); }
  });
}

test("session identities cannot choose arbitrary local or network endpoints", () => {
  for (const sessionId of ["../outside", "\\\\host\\share", "/tmp/anything", "bad", "", undefined]) {
    assert.throws(() => sessionRegistryKeyEndpoints({ sessionId, pid: process.pid }));
  }
  for (const pid of [0, -1, NaN, 2 ** 32, "123"]) {
    assert.throws(() => sessionRegistryKeyEndpoints({ sessionId: randomUUID(), pid }));
  }
});

test("Unix key discovery uses the protected account location and ignores the public UID directory", { skip: process.platform === "win32" }, t => {
  const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "key-home-")));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const { sessionRegistryKeyEndpoints: endpoint } = loadSource("src/Runtime/sessions/sessionRegistryKey.ts", {
    os: { userInfo: () => ({ homedir: home }) },
    fs: { ...fs, realpathSync: { ...fs.realpathSync, native: file => {
      if (String(file).startsWith("/run/user/")) throw Object.assign(new Error("no runtime directory"), { code: "ENOENT" });
      return fs.realpathSync.native(file);
    } }, lstatSync: file => {
      assert.ok(!String(file).startsWith("/tmp/r-console-keys-"));
      return fs.lstatSync(file);
    } },
  }, { "process.platform": '"linux"' });
  const identity = { sessionId: randomUUID(), pid: process.pid };
  assert.deepEqual(endpoint(identity), [path.join(home, ".r-console", identity.sessionId.replace(/-/g, ""))]);
  fs.chmodSync(home, 0o777);
  assert.throws(() => endpoint(identity), /not protected/);
  assert.equal(fs.statSync(home).mode & 0o777, 0o777, "never repair an untrusted parent's permissions");
});

test("Unix key discovery rejects a foreign-owned account location", { skip: process.platform === "win32" }, () => {
  const home = fs.realpathSync.native(os.userInfo().homedir);
  const { sessionRegistryKeyEndpoints: endpoint } = loadSource("src/Runtime/sessions/sessionRegistryKey.ts", {
    os: { userInfo: () => ({ homedir: home }) },
    fs: { ...fs, realpathSync: { ...fs.realpathSync, native: file => {
      if (String(file).startsWith("/run/user/")) throw Object.assign(new Error("no runtime directory"), { code: "ENOENT" });
      return fs.realpathSync.native(file);
    } }, lstatSync: file => {
      const stat = fs.lstatSync(file);
      return file === home ? Object.assign(Object.create(stat), { uid: process.getuid() + 1, mode: 0o40700 }) : stat;
    } },
  }, { "process.platform": '"linux"' });
  assert.throws(() => endpoint({ sessionId: randomUUID(), pid: process.pid }), /not protected/);
});

for (const homeName of ["x".repeat(90), "界".repeat(30)]) {
  test(`Linux long-home key reads retain and close their directory descriptor (${homeName[0]})`,
    { skip: process.platform === "win32" }, async t => {
      const parent = fs.mkdtempSync("/tmp/rck-");
      t.after(() => fs.rmSync(parent, { recursive: true, force: true }));
      const home = path.join(fs.realpathSync.native(parent), homeName);
      const directory = path.join(home, ".r-console");
      fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
      let rejectReply = false;
      const actual = await broker(t, socket => socket.end(response(rejectReply ? process.ppid : process.pid)));
      const endpoint = path.join(directory, actual.identity.sessionId.replace(/-/g, ""));
      assert.ok(Buffer.byteLength(endpoint) >= 108);
      if (homeName[0] === "界") assert.ok(endpoint.length < 108, "the limit counts bytes, not characters");
      let heldFd, changedDirectory = false, connections = 0;
      const { readSessionRegistryKey: read } = loadSource("src/Runtime/sessions/sessionRegistryKey.ts", {
        os: { userInfo: () => ({ homedir: home }) },
        fs: { ...fs,
          realpathSync: { ...fs.realpathSync, native: file => {
            if (String(file).startsWith("/run/user/")) throw Object.assign(new Error("no runtime directory"), { code: "ENOENT" });
            return fs.realpathSync.native(file);
          } },
          lstatSync: file => fs.lstatSync(file === endpoint ? actual.endpoint : file),
          openSync: (...args) => { heldFd = fs.openSync(...args); return heldFd; },
          fstatSync: fd => {
            const stat = fs.fstatSync(fd);
            return changedDirectory ? Object.assign(Object.create(stat), { ino: stat.ino + 1 }) : stat;
          },
        },
        net: { createConnection: options => {
          connections++;
          const match = /^\/proc\/self\/fd\/(\d+)\/([0-9a-f]{32})$/.exec(options.path);
          assert.ok(match, "long paths use a descriptor alias instead of a truncated sockaddr");
          heldFd = Number(match[1]);
          assert.equal(match[2], actual.identity.sessionId.replace(/-/g, ""));
          assert.equal(fs.fstatSync(heldFd).ino, fs.statSync(directory).ino);
          // Exercise the real socket transport on every Unix test host.
          // The Linux-only test below also exercises actual procfs resolution.
          return net.createConnection({ path: actual.endpoint });
        } },
      }, { "process.platform": '"linux"' });
      assert.deepEqual(await read(actual.identity), Buffer.alloc(32, 42));
      assert.throws(() => fs.fstatSync(heldFd), { code: "EBADF" });
      rejectReply = true;
      await assert.rejects(read(actual.identity), /different runtime/);
      assert.throws(() => fs.fstatSync(heldFd), { code: "EBADF" });
      changedDirectory = true;
      await assert.rejects(read(actual.identity), /directory changed/);
      assert.equal(connections, 2, "a changed directory must be rejected before connecting");
      assert.throws(() => fs.fstatSync(heldFd), { code: "EBADF" });
    });
}

for (const endpointBytes of [107, 108, "multibyte"]) {
  test(`Linux reads a real private broker at the pathname boundary (${endpointBytes})`, { skip: process.platform !== "linux" }, async t => {
    const parent = fs.realpathSync.native(fs.mkdtempSync("/tmp/rck-"));
    t.after(() => fs.rmSync(parent, { recursive: true, force: true }));
    const home = path.join(parent, endpointBytes === "multibyte" ? "界".repeat(40)
      : "x".repeat(endpointBytes - Buffer.byteLength(parent) - 45));
    const directory = path.join(home, ".r-console");
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    const api = loadSource("src/Runtime/sessions/sessionRegistryKey.ts", {
      os: { userInfo: () => ({ homedir: home }) },
    });
    const identity = { sessionId: randomUUID(), pid: process.pid };
    const endpoint = api.sessionRegistryKeyEndpoints(identity).find(value => value.startsWith(home + path.sep));
    if (typeof endpointBytes === "number") assert.equal(Buffer.byteLength(endpoint), endpointBytes);
    const fd = fs.openSync(directory, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
    const server = net.createServer(socket => {
      socket.once("data", () => socket.end(response()));
      socket.on("error", () => {});
    });
    const listenPath = `/proc/self/fd/${fd}/${path.basename(endpoint)}`;
    try {
      await new Promise((resolve, reject) => { server.once("error", reject); server.listen(listenPath, resolve); });
      fs.chmodSync(endpoint, 0o600);
      assert.ok(fs.lstatSync(endpoint).isSocket(), "the socket resides inside the account directory");
      assert.deepEqual(await api.readSessionRegistryKey(identity), Buffer.alloc(32, 42));
    } finally {
      await new Promise(resolve => server.close(resolve));
      fs.closeSync(fd);
    }
  });
}

test("Windows key reads require the native verifier and clear rejected output", async () => {
  const identity = { sessionId: randomUUID(), pid: process.pid };
  let fail = false, output;
  const calls = [];
  const { readSessionRegistryKey: read } = loadSource("src/Runtime/sessions/sessionRegistryKey.ts", {
    child_process: { execFile: (file, args, options, callback) => {
      calls.push({ file, args, options });
      output = Buffer.alloc(32, 42);
      const child = new (require('node:events').EventEmitter)();
      queueMicrotask(() => { child.emit('spawn'); callback(fail ? new Error("wrong server identity") : null, output,
        Buffer.from(fail ? 'session key pipe belongs to a different process' : '')); });
      return child;
    } },
    net: { createConnection: () => { throw new Error("must not accept an unverified pipe response"); } },
  }, { "process.platform": '"win32"' });
  await assert.rejects(read(identity), /verification is unavailable/);
  assert.equal(calls.length, 0);
  assert.deepEqual(await read(identity, "/packaged/R_CONSOLE_HOST.exe"), Buffer.alloc(32, 42));
  assert.deepEqual(calls[0].args, ["--read-session-key", identity.sessionId, String(identity.pid)]);
  assert.equal(calls[0].options.windowsHide, true);
  assert.ok(calls[0].options.timeout <= 4000);
  fail = true;
  await assert.rejects(read(identity, "/packaged/R_CONSOLE_HOST.exe"), /authenticated/);
  assert.deepEqual(output, Buffer.alloc(32));
});

test("private key broker supports fragmented replies without migration requests", { skip: process.platform === "win32" }, async t => {
  const { identity } = await broker(t, (socket, request) => {
    assert.equal(request.subarray(0, 4).toString(), "RCK1");
    assert.deepEqual(request.subarray(4), Buffer.alloc(33));
    socket.write(response().subarray(0, 5));
    setImmediate(() => socket.end(response().subarray(5)));
  });
  const key = await readSessionRegistryKey(identity);
  assert.deepEqual(key, Buffer.alloc(32, 42));
  key.fill(0);
});

for (const kind of ["wrong PID", "oversized", "bad magic", "truncated", "nonzero status"]) {
  test(`key reader rejects ${kind}`, { skip: process.platform === "win32" }, async t => {
    const { identity } = await broker(t, socket => {
      const bytes = response(kind === "wrong PID" ? process.ppid : process.pid, kind === "nonzero status" ? 1 : 0);
      if (kind === "bad magic") bytes[0] = 0;
      socket.end(kind === "oversized" ? Buffer.concat([bytes, Buffer.alloc(1)]) : kind === "truncated" ? bytes.subarray(0, 15) : bytes);
    });
    await assert.rejects(readSessionRegistryKey(identity));
  });
}

for (const index of [0, 1]) {
  for (const kind of ["unsafe permissions", "wrong PID", "stalled broker"]) {
    test(`Linux candidate ${index}: ${kind} survives a missing alternative`,
      { skip: process.platform === "win32" }, async t => {
        const { api } = linuxKeyLocations(t);
        let connected = false;
        const { identity, endpoint } = await broker(t, socket => {
          connected = true;
          if (kind === "wrong PID") socket.end(response(process.ppid));
        }, { api, index });
        if (kind === "unsafe permissions") fs.chmodSync(endpoint, 0o666);
        const start = Date.now();
        await assert.rejects(api.readSessionRegistryKey(identity), kind === "unsafe permissions"
          ? /not private/ : kind === "wrong PID" ? /different runtime/ : /timed out/);
        assert.equal(connected, kind !== "unsafe permissions");
        assert.ok(Date.now() - start < 5000, "candidate discovery shares one bounded deadline");
      });
  }
}

test("Linux key discovery retains the first rejection when both brokers reject", { skip: process.platform === "win32" }, async t => {
  const { api } = linuxKeyLocations(t);
  const { identity } = await broker(t, socket => socket.end(response(process.ppid)), { api });
  await broker(t, socket => socket.end(response(process.pid, 1)), { api, index: 1, identity });
  await assert.rejects(api.readSessionRegistryKey(identity), /different runtime/);
});

test("Linux key discovery can use a valid fallback after a rejected broker", { skip: process.platform === "win32" }, async t => {
  const { api } = linuxKeyLocations(t);
  const { identity } = await broker(t, socket => socket.end(response(process.ppid)), { api });
  await broker(t, socket => socket.end(response()), { api, index: 1, identity });
  assert.deepEqual(await api.readSessionRegistryKey(identity), Buffer.alloc(32, 42));
});

test("Linux key discovery retries missing endpoints until a broker appears", { skip: process.platform === "win32" }, async t => {
  const { api } = linuxKeyLocations(t);
  const identity = { sessionId: randomUUID(), pid: process.pid };
  const reading = api.readSessionRegistryKey(identity);
  // The first attempt has already observed both missing directories.
  await broker(t, socket => socket.end(response()), { api, index: 1, identity });
  assert.deepEqual(await reading, Buffer.alloc(32, 42));
});

for (const scenario of ['valid', 'wrong session', 'wrong pid', 'invalid port']) {
  test(`connection metadata uses the protected broker: ${scenario}`, { skip: process.platform === 'win32' }, async t => {
    const { readSessionConnection } = loadSource('src/Runtime/sessions/sessionRegistryKey.ts');
    const identity = { sessionId: randomUUID(), pid: process.pid };
    await broker(t, (socket, request) => {
      assert.equal(request.subarray(0, 4).toString(), 'RCI1');
      const body = Buffer.from(JSON.stringify({ ...identity, port: scenario === 'invalid port' ? 65536 : 12345,
        protocolVersion: 4, ...(scenario === 'wrong session' ? { sessionId: randomUUID() } : {}),
        ...(scenario === 'wrong pid' ? { pid: process.pid + 1 } : {}) }));
      const header = Buffer.alloc(13); header.write('RCI1'); header.writeUInt32LE(process.pid, 4); header.writeUInt32LE(body.length, 9);
      socket.end(Buffer.concat([header, body]));
    }, { identity });
    if (scenario === 'valid') {
      assert.deepEqual(await readSessionConnection(identity.sessionId, undefined, identity.pid),
        { ...identity, port: 12345, protocolVersion: 4 });
      assert.equal((await readSessionConnection(identity.sessionId)).pid, identity.pid);
      await assert.rejects(readSessionConnection(identity.sessionId, undefined, identity.pid + 1));
    } else await assert.rejects(readSessionConnection(identity.sessionId));
  });
}

for (const method of ['readSessionCredential', 'readSessionConnection']) {
  for (const reason of ['session key pipe belongs to a different user', 'session key pipe belongs to a different process', 'invalid session broker response', 'session key transfer timed out', 'All pipe instances are busy. (os error 231)', 'The system cannot find the file specified. (os error 2)', 'The pipe has been ended. (os error 109)']) {
    test(`Windows ${method} classifies ${reason} without retaining helper output`, async () => {
      const output = Buffer.alloc(32, 42), diagnostics = Buffer.from(reason);
      const api = loadSource('src/Runtime/sessions/sessionRegistryKey.ts', {
        child_process: { execFile: (_file, _args, _options, callback) => {
          const child = new (require('node:events').EventEmitter)();
          queueMicrotask(() => { child.emit('spawn'); callback(new Error('helper failed'), output, diagnostics); });
          return child;
        } },
      }, { 'process.platform': '"win32"' });
      const identity = { sessionId: randomUUID(), pid: process.pid };
      const pending = method === 'readSessionCredential' ? api[method](identity, '/helper') : api[method](identity.sessionId, '/helper', identity.pid);
      await assert.rejects(pending, error => reason.includes('timed out') ? error.stage === 'timeout' && error.runtimeRetryable :
        reason.includes('os error 231') ? error.code === 'EBUSY' && error.runtimeRetryable :
        /os error (2|109)\)/.test(reason) ? error.stage === 'transport' && error.runtimeRetryable : error.name === 'BackendAuthenticationError' && !error.retryable);
      if (reason.includes('different user')) await assert.rejects(pending, error => error instanceof api.SessionForeignUserError);
      assert.ok(output.every(byte => byte === 0));
      assert.ok(diagnostics.every(byte => byte === 0));
    });
  }
}

for (const scenario of ['stale', 'new', 'replaced socket', 'replaced directory', 'permission failure', 'timeout', 'authentication failure', 'symlink', 'foreign socket', 'unsafe directory']) {
  test(`Unix discovery cleanup preserves safety for ${scenario}`, { skip: process.platform === 'win32' }, async t => {
    const { EventEmitter } = require('node:events');
    const identity = { sessionId: randomUUID(), pid: process.pid }, removed = [];
    let socketStats = 0, directoryStats = 0;
    const now = Date.now();
    const stat = (directory, inode) => ({
      isDirectory: () => directory, isSocket: () => !directory && scenario !== 'symlink',
      uid: process.getuid() + (!directory && scenario === 'foreign socket' ? 1 : 0),
      mode: directory ? (scenario === 'unsafe directory' ? 0o777 : 0o700) : 0o600,
      dev: 1, ino: inode, ctimeMs: now - (scenario === 'new' ? 0 : 60000),
    });
    const api = loadSource('src/Runtime/sessions/sessionRegistryKey.ts', {
      child_process: { execFileSync: () => '/private' },
      fs: { ...fs, realpathSync: { ...fs.realpathSync, native: target => target },
        lstatSync: target => {
          if (target.endsWith(identity.sessionId.replaceAll('-', ''))) {
            return stat(false, scenario === 'replaced socket' && ++socketStats > 1 ? 3 : 2);
          }
          if (target.endsWith('.r-console')) {
            return stat(true, scenario === 'replaced directory' && ++directoryStats > 1 ? 4 : 1);
          }
          return stat(true, 1);
        },
        unlinkSync: target => removed.push(target),
      },
      net: { createConnection: () => {
        const socket = new EventEmitter();
        socket.destroy = () => {}; socket.write = () => {};
        queueMicrotask(() => {
          if (scenario === 'authentication failure') socket.emit('data', Buffer.alloc(80));
          else socket.emit('error', Object.assign(new Error('unavailable'), {
            code: scenario === 'permission failure' ? 'EACCES' : scenario === 'timeout' ? 'ETIMEDOUT' : 'ECONNREFUSED',
          }));
        });
        return socket;
      } },
    }, { 'process.platform': '"darwin"' });
    await assert.rejects(api.readSessionConnection(identity.sessionId));
    assert.equal(removed.length, scenario === 'stale' ? 1 : 0);
    if (removed.length) assert.equal(removed[0], `/private/.r-console/${identity.sessionId.replaceAll('-', '')}`);
  });
}
