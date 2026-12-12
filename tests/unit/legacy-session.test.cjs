const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const net = require("node:net");
const { once } = require("node:events");
const { createHmac } = require("node:crypto");
const { test } = require("node:test");
const loadSource = require("../helpers/load-source.cjs");
const { session } = require("../helpers/persistent-session.cjs");

function u32(value) { const bytes = Buffer.alloc(4); bytes.writeUInt32LE(value); return bytes; }
function string(value) { const bytes = Buffer.from(value); return Buffer.concat([u32(bytes.length), bytes]); }
function frame(kind, payload) {
  const header = Buffer.alloc(12);
  header.writeUInt32LE(payload.length); header.writeUInt16LE(kind, 4);
  return Buffer.concat([header, payload]);
}
function greeting(pid, protocolVersion = 2, capabilities = ["shutdown"]) {
  return Buffer.concat([
    frame(1, Buffer.concat([u32(protocolVersion), string("embedded-r-host"), u32(capabilities.length), ...capabilities.map(string)])),
    frame(20, Buffer.concat([u32(pid), Buffer.from([0, 1])])),
  ]);
}

function fixture(t, { platform = "win32", currentVersion = 4, protocolVersion = 2, forbidConnection = false } = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "rconsole-old-process-test-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const entry = session({ pid: 4242, protocolVersion });
  const registry = loadSource("src/Runtime/sessions/persistentSessionRegistry.ts", {
    "../backend/backendProtocol": { BACKEND_PROTOCOL_VERSION: currentVersion },
  });
  const bootstrap = path.join(directory, 'r-console-session-' + entry.terminal.runtime.sessionId + '.json');
  const writeBootstrap = () => fs.writeFileSync(bootstrap, JSON.stringify({ pid: 4242, port: entry.terminal.runtime.port, protocolVersion }));
  writeBootstrap();
  let alive = true;
  const historicalReads = [];
  const forbidden = operation => {
    historicalReads.push(operation);
    assert.fail('Shutdown must not inspect historical files or processes');
  };
  const inspect = operation => () => forbidden(operation);
  const launch = operation => executable => forbidden(`${operation}: ${executable}`);
  const api = loadSource("src/Runtime/sessions/legacySession.ts", {
    fs: { ...fs,
      ...Object.fromEntries(['readlink', 'readFile', 'stat', 'open', 'readlinkSync', 'readFileSync', 'statSync', 'openSync']
        .map(operation => [operation, inspect(`filesystem inspection: ${operation}`)])),
      promises: { ...fs.promises, ...Object.fromEntries(['readlink', 'readFile', 'stat', 'open']
        .map(operation => [operation, inspect(`filesystem inspection: promises.${operation}`)])) },
    },
    child_process: Object.fromEntries(['execFile', 'execFileSync', 'exec', 'execSync', 'spawn', 'spawnSync', 'fork']
      .map(operation => [operation, launch(operation)])),
    ...(forbidConnection ? {
      net: { createConnection: inspect('TCP createConnection'), connect: inspect('TCP connect'),
        Socket: class { constructor() { forbidden('TCP Socket'); } } },
      './sessionRegistryKey': { readSessionConnection: inspect('broker metadata'), readSessionCredential: inspect('broker credential') },
      './windowsRuntimeSelection': { WindowsRuntimeSelection: class { constructor() { forbidden('Windows helper'); } } },
      '../backend/backendAuthentication': { authenticateBackendSocket: inspect('authentication') },
      '../backend/backendProtocol': { encodeShutdownFrame: inspect('shutdown command'), parseBackendFrames: inspect('backend response') },
    } : {}),
    "./persistentSessionRegistry": { ...registry,
      isProcessAlive: () => forbidConnection ? forbidden('process liveness inspection') : alive },
  }, { "process.platform": JSON.stringify(platform) });
  return { ...api, entry, bootstrap, writeBootstrap, historicalReads, stop: () => { alive = false; } };
}

for (const platform of ['win32', 'linux', 'darwin']) {
  for (const version of [undefined, 1]) test('unsupported backend protocol ' + version + ' rejects before process inspection, PowerShell, TCP or shutdown (' + platform + ')', async t => {
    const f = fixture(t, { platform, forbidConnection: true });
    if (version === undefined) delete f.entry.terminal.runtime.protocolVersion;
    else f.entry.terminal.runtime.protocolVersion = version;
    for (const credential of [undefined, 'a'.repeat(64)]) {
      if (credential === undefined) delete f.entry.terminal.runtime.authToken;
      else f.entry.terminal.runtime.authToken = credential;
      const selection = { prepare: () => { f.historicalReads.push('selected broker request'); assert.fail('Unsupported sessions cannot use a broker'); } };
      for (const args of [[], ['/helper'], ['/helper', selection]]) {
        await assert.rejects(f.closeLegacySession(f.entry, ...args), /older protocol version/);
      }
    }
    assert.deepEqual(f.historicalReads, []);
  });
}

async function endpoint(t, f, bytes) {
  const received = [];
  const sockets = new Set();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on("error", () => {});
    socket.on("data", (data) => {
      received.push(data);
      f.stop();
      socket.end();
    });
    // Exercise the same fragmented framing as a real backend.
    socket.write(bytes.subarray(0, 7));
    setImmediate(() => socket.write(bytes.subarray(7)));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { for (const socket of sockets) socket.destroy(); server.close(); });
  f.entry.terminal.runtime.port = server.address().port;
  f.writeBootstrap();
  return received;
}

async function authenticatedEndpoint(t, f, { forgedProof = false, liveVersion = f.entry.terminal.runtime.protocolVersion, livePid = 4242, liveCapabilities, resetOnShutdown = false } = {}) {
  const commands = [];
  const sockets = new Set();
  const token = f.entry.terminal.runtime.authToken;
  const nonce = Buffer.alloc(32, 17);
  const mac = (context, clientNonce) => createHmac("sha256", Buffer.from(token, "ascii"))
    .update(context).update(nonce).update(clientNonce).digest();
  const server = net.createServer(socket => {
    sockets.add(socket);
    socket.on("error", () => {});
    let carry = Buffer.alloc(0);
    let authenticated = false;
    socket.on("data", chunk => {
      if (authenticated) {
        commands.push(chunk);
        f.stop();
        if (resetOnShutdown) socket.resetAndDestroy(); else socket.end();
        return;
      }
      carry = Buffer.concat([carry, chunk]);
      if (carry.length < 76) return;
      assert.equal(carry.readUInt16LE(4), 23);
      const clientNonce = carry.subarray(12, 44);
      assert.deepEqual(carry.subarray(44, 76), mac("rconsole-backend-client-v2", clientNonce));
      assert.equal(carry.length, 76, "no shutdown may be sent before server authentication");
      authenticated = true;
      socket.write(Buffer.concat([
        frame(24, forgedProof ? Buffer.alloc(32, 99) : mac("rconsole-backend-server-v2", clientNonce)),
        greeting(livePid, liveVersion, liveCapabilities),
      ]));
    });
    socket.write(frame(22, nonce));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { for (const socket of sockets) socket.destroy(); server.close(); });
  f.entry.terminal.runtime.port = server.address().port;
  f.writeBootstrap();
  return commands;
}

for (const platform of ["win32", "linux", "darwin"]) {
  test(`protocol 2 to 3 cleanup authenticates then shuts down (${platform})`, async t => {
    const f = fixture(t, { platform, protocolVersion: 2, currentVersion: 3 });
    const commands = await authenticatedEndpoint(t, f);
    await f.closeLegacySession(f.entry);
    assert.deepEqual(Buffer.concat(commands), frame(17, Buffer.alloc(0)));
  });
}

test("protocol 3 cleanup after upgrade to 4 accepts only minimal shutdown credentials", async t => {
  const f = fixture(t, { protocolVersion: 3, currentVersion: 4 });
  const commands = await authenticatedEndpoint(t, f);
  const { sessionId, pid, port, protocolVersion, authToken } = f.entry.terminal.runtime;
  const minimal = { terminal: { runtime: { sessionId, pid, port, protocolVersion, authToken } } };
  await f.closeLegacySession(minimal);
  assert.deepEqual(Buffer.concat(commands), frame(17, Buffer.alloc(0)));
});

for (const options of [{ forgedProof: true }, { liveVersion: 1 }, { livePid: 4243 }, { liveCapabilities: [] }]) {
  test(`authenticated cleanup rejects mismatched identity: ${JSON.stringify(options)}`, async t => {
    const f = fixture(t, { protocolVersion: 2, currentVersion: 3 });
    const commands = await authenticatedEndpoint(t, f, options);
    const original = fs.readFileSync(f.bootstrap);
    await assert.rejects(f.closeLegacySession(f.entry));
    assert.deepEqual(commands, []);
    assert.deepEqual(f.historicalReads, []);
    assert.deepEqual(fs.readFileSync(f.bootstrap), original);
  });
}

test("an authenticated old session never falls back to unauthenticated shutdown", async t => {
  const f = fixture(t, { protocolVersion: 2, currentVersion: 3 });
  const received = await endpoint(t, f, greeting(4242, 1));
  await assert.rejects(f.closeLegacySession(f.entry));
  assert.deepEqual(received, []);
});

for (const platform of ['win32', 'linux', 'darwin']) {
  for (const bootstrapState of ['missing', 'malformed']) {
    test(`authenticated shutdown ignores ${bootstrapState} bootstrap and environment (${platform})`, async t => {
      const f = fixture(t, { platform, protocolVersion: 2, currentVersion: 4 });
      const commands = await authenticatedEndpoint(t, f);
      if (bootstrapState === 'missing') fs.rmSync(f.bootstrap);
      else fs.writeFileSync(f.bootstrap, '{broken');
      await f.closeLegacySession(f.entry);
      assert.deepEqual(Buffer.concat(commands), frame(17, Buffer.alloc(0)));
      assert.deepEqual(f.historicalReads, [], 'neither content, timestamps nor environment participate in authentication');
    });
  }
}

test('mutual authentication and matching backend identity allow shutdown when OS inspection is unavailable', async t => {
  const f = fixture(t, { protocolVersion: 2, currentVersion: 4 });
  const commands = await authenticatedEndpoint(t, f);
  await f.closeLegacySession(f.entry);
  assert.deepEqual(Buffer.concat(commands), frame(17, Buffer.alloc(0)));
  assert.deepEqual(f.historicalReads, []);
});

test('unavailable OS inspection never permits shutdown without a valid mutual-authentication proof', async t => {
  const f = fixture(t, { protocolVersion: 2, currentVersion: 4 });
  const commands = await authenticatedEndpoint(t, f, { forgedProof: true });
  const original = fs.readFileSync(f.bootstrap);
  await assert.rejects(f.closeLegacySession(f.entry), /identity verification failed/);
  assert.deepEqual(commands, []);
  assert.deepEqual(f.historicalReads, []);
  assert.deepEqual(fs.readFileSync(f.bootstrap), original);
});

test('authenticated shutdown accepts a connection reset only after process exit', async t => {
  const f = fixture(t);
  const commands = await authenticatedEndpoint(t, f, { resetOnShutdown: true });
  await f.closeLegacySession(f.entry);
  assert.deepEqual(Buffer.concat(commands), frame(17, Buffer.alloc(0)));
});
