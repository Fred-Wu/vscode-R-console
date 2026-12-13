const assert = require("node:assert/strict");
const { createHmac } = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const net = require("node:net");
const { once } = require("node:events");
const { test } = require("node:test");
const source = require("../helpers/load-source.cjs");
// The separate-request path remains the Unix implementation; Windows helpers have their own suite.
const loadSource = (file, mocks = {}, define = {}) => source(file, mocks, { 'process.platform': '"linux"', ...define });
const { authenticateBackendSocket, BackendAuthenticationError, BACKEND_AUTH_TIMEOUT_MS } =
  loadSource("src/Runtime/backend/backendAuthentication.ts");

function connectFixture(backend, state, info) {
  state.reconnectInfo = info;
  backend.resolveReconnectInfo = async () => info;
  backend.waitForRuntimeState = async socket => socket;
  return backend.connectSocketWithRetry(state, 1);
}

const token = Buffer.from("0123456789abcdef".repeat(4), "ascii");

test("Rust and TypeScript use the same backend authentication deadline", () => {
  const source = fs.readFileSync(path.join(__dirname, "../../sidecar/pty-host/src/protocol.rs"), "utf8");
  const matched = /^const BACKEND_AUTH_TIMEOUT: Duration = Duration::from_secs\((\d+)\);$/m.exec(source);
  assert.ok(matched, "Rust must declare the backend authentication deadline");
  assert.equal(BACKEND_AUTH_TIMEOUT_MS, Number(matched[1]) * 1000);
});
function frame(kind, payload) {
  const header = Buffer.alloc(12);
  header.writeUInt32LE(payload.length, 0);
  header.writeUInt16LE(kind, 4);
  return Buffer.concat([header, payload]);
}
function mac(context, serverNonce, clientNonce) {
  return createHmac("sha256", token)
    .update(context).update(serverNonce).update(clientNonce).digest();
}
async function startServer(t, respond) {
  const server = net.createServer((socket) => {
    socket.on("error", () => {});
    respond(socket);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  return server.address().port;
}
async function connect(port) {
  const socket = net.createConnection({ host: "127.0.0.1", port });
  const credential = Buffer.from(token);
  try { return await authenticateBackendSocket(socket, credential, 400); }
  finally { credential.fill(0); }
}

test("backend waits for valid server identity and preserves backlog after authentication", async (t) => {
  const nonce = Buffer.alloc(32, 7);
  const backlog = frame(8, Buffer.from([0, 65]));
  let observedProof;
  const port = await startServer(t, (socket) => {
    socket.write(frame(22, nonce));
    socket.on("data", (chunk) => {
      observedProof = chunk;
      assert.equal(chunk.readUInt16LE(4), 23);
      assert.equal(chunk.readUInt32LE(0), 64);
      const clientNonce = chunk.subarray(12, 44);
      assert.deepEqual(chunk.subarray(44, 76), mac("rconsole-backend-client-v2", nonce, clientNonce));
      socket.write(Buffer.concat([
        frame(24, mac("rconsole-backend-server-v2", nonce, clientNonce)),
        backlog,
      ]));
    });
  });
  const socket = await connect(port);
  assert.equal(observedProof.includes(token), false, "the reusable secret must stay private");
  const output = once(socket, "data");
  socket.resume();
  assert.deepEqual((await output)[0], backlog);
  socket.destroy();
});

test("fake backend cannot impersonate the R process by receiving the client proof", async (t) => {
  const nonce = Buffer.alloc(32, 8);
  const port = await startServer(t, (socket) => {
    socket.write(frame(22, nonce));
    socket.once("data", () => socket.end(frame(24, Buffer.alloc(32, 99))));
  });
  await assert.rejects(connect(port), BackendAuthenticationError);
});

test("malformed and replayed backend frames fail closed", async (t) => {
  const nonce = Buffer.alloc(32, 9);
  const staleServerProof = mac("rconsole-backend-server-v2", Buffer.alloc(32, 2), Buffer.alloc(32, 4));
  const port = await startServer(t, (socket) => {
    socket.write(frame(22, nonce));
    socket.once("data", () => socket.end(frame(24, staleServerProof)));
  });
  await assert.rejects(connect(port), /identity verification failed/);
});

test("incomplete server handshake is bounded by a timeout", async (t) => {
  const port = await startServer(t, () => {});
  const socket = net.createConnection({ host: "127.0.0.1", port });
  const credential = Buffer.from(token);
  try { await assert.rejects(authenticateBackendSocket(socket, credential, 50), /timed out/); }
  finally { credential.fill(0); }
});

test("transport closure is retryable but forged server identity is fatal", () => {
  assert.equal(new BackendAuthenticationError("disconnected", true).retryable, true);
  assert.equal(new BackendAuthenticationError("forged server proof").retryable, false);
});

test("runtime backend retries a transient closed handshake without trusting an invalid proof", async (t) => {
  const credentials = [];
  const { RustSidecarRuntimeBackend } = loadSource("src/Runtime/backend/runtimeBackend.ts", {
    "../sessions/sessionRegistryKey": { isSessionRegistryIdentity: () => true, readSessionCredential: async () => {
      const copy = Buffer.from(token); credentials.push(copy); return copy;
    } },
  });
  const backend = new RustSidecarRuntimeBackend("unused");
  const serverNonce = Buffer.alloc(32, 17);
  let connections = 0;
  const port = await startServer(t, (socket) => {
    connections++;
    if (connections === 1) {
      socket.destroy();
      return;
    }
    socket.write(frame(22, serverNonce));
    socket.once("data", (clientProof) => {
      const clientNonce = clientProof.subarray(12, 44);
      socket.write(frame(24, mac("rconsole-backend-server-v2", serverNonce, clientNonce)));
    });
  });
  const info = { sessionId: "transient", port, protocolVersion: 4 };
  const state = { child: undefined, attachGeneration: 1, explicitClose: false };
  const socket = await connectFixture(backend, state, info);
  assert.ok(credentials.every(copy => copy.every(byte => byte === 0)));
  assert.ok(connections >= 2, "a prematurely closed socket must not permanently prevent reconnection");
  socket.destroy();
});

for (const outcome of ["success", "forged proof", "closed connection"]) {
  test(`runtime credential is reacquired and erased after ${outcome}`, async t => {
    const copies = [];
    const { RustSidecarRuntimeBackend } = loadSource("src/Runtime/backend/runtimeBackend.ts", {
      "../sessions/sessionRegistryKey": { isSessionRegistryIdentity: () => true, readSessionCredential: async () => {
        const copy = Buffer.from(token); copies.push(copy); return copy;
      } },
    });
    const backend = new RustSidecarRuntimeBackend("unused");
    const nonce = Buffer.alloc(32, 19);
    const port = await startServer(t, socket => {
      if (outcome === "closed connection") { socket.destroy(); return; }
      socket.write(frame(22, nonce));
      socket.once("data", proof => socket.write(frame(24, outcome === "success"
        ? mac("rconsole-backend-server-v2", nonce, proof.subarray(12, 44)) : Buffer.alloc(32, 99))));
    });
    const info = { sessionId: "11111111-1111-1111-1111-111111111111", pid: process.pid, port, protocolVersion: 4 };
    // Obsolete saved credentials must be ignored; connections use fresh buffers.
    const handle = backend.reconnect({ ...info, authToken: token.toString("ascii") });
    assert.equal(backend.sessionStates.get(handle).authToken, undefined);
    assert.equal(backend.sessionStates.get(handle).reconnectInfo.authToken, undefined);
    for (let i = 0; i < 2; i++) {
      if (outcome === "success") (await backend.connectSocket(info)).destroy();
      else await assert.rejects(backend.connectSocket(info));
      assert.equal(copies.length, i + 1, "every connection fetches a fresh operation copy");
      assert.ok(copies.every(copy => copy.every(byte => byte === 0)), "no credential copy remains after the handshake");
    }
  });
}

test("cancelling during credential retrieval clears the late copy without opening a connection", async () => {
  let release, started;
  const pending = new Promise(resolve => { started = resolve; });
  const copy = Buffer.from(token);
  const { RustSidecarRuntimeBackend } = loadSource("src/Runtime/backend/runtimeBackend.ts", {
    "../sessions/sessionRegistryKey": { isSessionRegistryIdentity: () => true, readSessionCredential: () => {
      started(); return new Promise(resolve => { release = resolve; });
    } },
    net: { createConnection: () => assert.fail("cancelled authentication must not open a socket") },
  });
  const backend = new RustSidecarRuntimeBackend("unused");
  const state = { attachGeneration: 1, explicitClose: false };
  const connecting = connectFixture(backend, state, { sessionId: "test", port: 12345, protocolVersion: 4 });
  await pending;
  state.attachGeneration++;
  release(copy);
  await assert.rejects(connecting, /cancelled/);
  assert.ok(copy.every(byte => byte === 0));
});

for (const platform of ['win32', 'linux', 'darwin']) {
  test(`shutdown uses one route per confirmed attempt on ${platform}`, async () => {
    const { RustSidecarRuntimeBackend } = source('src/Runtime/backend/runtimeBackend.ts', {}, {
      'process.platform': JSON.stringify(platform),
    });
    const backend = new RustSidecarRuntimeBackend('unused');
    const handle = backend.reconnect({ sessionId: require('node:crypto').randomUUID(), port: 12345, pid: process.pid, protocolVersion: 4 });
    const state = backend.sessionStates.get(handle);
    const calls = [];
    state.socket = { destroyed: false, write() { calls.push('write'); throw Error('write failed'); } };
    backend.shutdownDetachedSession = async () => { calls.push('detached'); throw Error('broker unavailable'); };
    await assert.rejects(backend.closeAndWait(handle), /Could not confirm runtime shutdown/);
    assert.deepEqual(calls, ['write']);
    assert.ok(backend.isAlive(handle));
    state.socket.destroyed = true;
    await assert.rejects(backend.closeAndWait(handle), /broker unavailable/);
    assert.deepEqual(calls, ['write', 'detached']);
    assert.ok(backend.isAlive(handle));
  });
}

for (const stage of ['metadata', 'credential']) {
  test(`confirmed close aborts the outstanding Unix ${stage} lookup and uses a separate shutdown request`, async () => {
    const info = { sessionId: 'restoring', port: 12345, pid: process.pid, protocolVersion: 4 };
    const started = Promise.withResolvers();
    const wait = signal => {
      started.resolve(signal);
      return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
    };
    const { RustSidecarRuntimeBackend } = loadSource('src/Runtime/backend/runtimeBackend.ts', {
      '../sessions/sessionRegistryKey': {
        isSessionRegistryIdentity: () => true,
        readSessionConnection: async (_id, _pid, signal) => stage === 'metadata' ? wait(signal) : info,
        readSessionCredential: async (_info, signal) => wait(signal),
      },
    });
    const backend = new RustSidecarRuntimeBackend('unused');
    const handle = backend.reconnect(info);
    const state = backend.sessionStates.get(handle);
    const connecting = backend.connectSocketWithRetry(state, state.attachGeneration);
    const signal = await started.promise;
    assert.equal(signal, state.pendingConnect.signal);
    backend.shutdownDetachedSession = async () => { throw Error('independent shutdown'); };
    await Promise.all([
      assert.rejects(connecting, /cancelled/),
      assert.rejects(backend.closeAndWait(handle), /independent shutdown/),
    ]);
    assert.ok(signal.aborted);
    assert.ok(backend.isAlive(handle));
  });
}

test('reattachment retries unavailable credentials and eventually authenticates', async t => {
  let reads = 0;
  const { RustSidecarRuntimeBackend } = loadSource('src/Runtime/backend/runtimeBackend.ts', {
    '../sessions/sessionRegistryKey': { isSessionRegistryIdentity: () => true, readSessionCredential: async () => {
      if (++reads < 3) throw new Error('temporary broker failure');
      return Buffer.from(token);
    } },
  });
  const nonce = Buffer.alloc(32, 21);
  const port = await startServer(t, socket => {
    socket.write(frame(22, nonce));
    socket.once('data', proof => socket.write(frame(24, mac('rconsole-backend-server-v2', nonce, proof.subarray(12, 44)))));
  });
  const backend = new RustSidecarRuntimeBackend('unused');
  const socket = await connectFixture(backend, { attachGeneration: 1, explicitClose: false }, { sessionId: 'test', pid: process.pid, port, protocolVersion: 4 });
  socket.destroy(); assert.equal(reads, 3);
});

test('three attempts cover metadata, credential and authentication failures together', async t => {
  const order = [];
  let metadataReads = 0;
  let credentialReads = 0;
  const port = await startServer(t, socket => { order.push('authenticate'); socket.destroy(); });
  const info = { sessionId: 'test', pid: process.pid, port, protocolVersion: 4 };
  const { RustSidecarRuntimeBackend } = loadSource('src/Runtime/backend/runtimeBackend.ts', {
    '../sessions/sessionRegistryKey': {
      isSessionRegistryIdentity: () => true,
      readSessionConnection: async () => {
        order.push('metadata');
        if (++metadataReads === 1) throw new Error('metadata unavailable');
        return info;
      },
      readSessionCredential: async () => {
        order.push('credential');
        if (++credentialReads === 1) throw new Error('credential unavailable');
        return Buffer.from(token);
      },
    },
  });
  const backend = new RustSidecarRuntimeBackend('unused');
  await assert.rejects(backend.connectSocketWithRetry({ reconnectInfo: info, attachGeneration: 1 }, 1), /closed/);
  assert.deepEqual(order, ['metadata', 'metadata', 'credential', 'metadata', 'credential', 'authenticate']);
});

test('unavailable metadata stops after exactly three attempts without reading credentials', async () => {
  let reads = 0;
  const { RustSidecarRuntimeBackend } = loadSource('src/Runtime/backend/runtimeBackend.ts', {
    '../sessions/sessionRegistryKey': {
      readSessionConnection: async () => { reads++; throw new Error('metadata unavailable'); },
      readSessionCredential: async () => assert.fail('metadata must precede credentials'),
    },
  });
  await assert.rejects(new RustSidecarRuntimeBackend('unused').connectSocketWithRetry({
    reconnectInfo: { sessionId: 'test', pid: process.pid }, attachGeneration: 1,
  }, 1), /metadata unavailable/);
  assert.equal(reads, 3);
});

for (const outcome of ['response', 'failure']) {
  test(`cancellation during a delayed metadata ${outcome} prevents credentials and retries`, async () => {
    let resolveMetadata, rejectMetadata, reads = 0;
    const response = new Promise((resolve, reject) => { resolveMetadata = resolve; rejectMetadata = reject; });
    const { RustSidecarRuntimeBackend } = loadSource('src/Runtime/backend/runtimeBackend.ts', {
      '../sessions/sessionRegistryKey': {
        readSessionConnection: () => { reads++; return response; },
        readSessionCredential: async () => assert.fail('cancelled attachment must not read credentials'),
      },
    });
    const state = { reconnectInfo: { sessionId: 'test', pid: process.pid }, attachGeneration: 1 };
    const pending = new RustSidecarRuntimeBackend('unused').connectSocketWithRetry(state, 1);
    await new Promise(resolve => setTimeout(resolve, 150));
    assert.equal(reads, 1, 'a pending request must not overlap another attempt');
    state.attachGeneration++;
    if (outcome === 'response') resolveMetadata({ ...state.reconnectInfo, protocolVersion: 4 });
    else rejectMetadata(new Error('metadata unavailable'));
    await assert.rejects(pending, /cancelled/);
    assert.equal(reads, 1);
  });
}

test('authentication timeouts close each socket before retrying the full sequence', async t => {
  const order = [], sockets = [], credentials = [];
  const port = await startServer(t, () => {});
  const info = { sessionId: 'test', pid: process.pid, port, protocolVersion: 4 };
  const { RustSidecarRuntimeBackend } = loadSource('src/Runtime/backend/runtimeBackend.ts', {
    '../sessions/sessionRegistryKey': {
      isSessionRegistryIdentity: () => true,
      readSessionConnection: async () => {
        assert.ok(sockets.every(socket => socket.destroyed));
        order.push('metadata'); return info;
      },
      readSessionCredential: async () => {
        order.push('credential');
        const copy = Buffer.from(token); credentials.push(copy); return copy;
      },
    },
    './backendAuthentication': {
      BackendAuthenticationError,
      authenticateBackendSocket: (socket, credential) => {
        sockets.push(socket); order.push('authenticate');
        return authenticateBackendSocket(socket, credential, 50);
      },
    },
  });
  await assert.rejects(new RustSidecarRuntimeBackend('unused').connectSocketWithRetry({
    reconnectInfo: info, attachGeneration: 1,
  }, 1), /timed out/);
  assert.deepEqual(order, Array(3).fill(['metadata', 'credential', 'authenticate']).flat());
  assert.ok(sockets.every(socket => socket.destroyed));
  assert.ok(credentials.every(copy => copy.every(byte => byte === 0)));
});

test('startup awaits the detached runtime identity before checking the exited launcher', async () => {
  const info = { sessionId: 'test', pid: process.pid, port: 12345, protocolVersion: 4 };
  const { RustSidecarRuntimeBackend } = loadSource('src/Runtime/backend/runtimeBackend.ts');
  const backend = new RustSidecarRuntimeBackend('unused');
  const socket = { destroy() {} };
  backend.connectSocket = async () => socket;
  backend.waitForRuntimeState = async value => value;
  const state = {
    reconnectInfo: { sessionId: 'test', pid: -1 },
    startup: Promise.resolve({ persistent: false, runtime: info }),
    child: { pid: -1, exitCode: 0, signalCode: null }, attachGeneration: 1,
  };
  assert.equal(await backend.connectSocketWithRetry(state, 1), socket);
});

for (const outcome of ['pending', 'failed', 'transient', 'ephemeral']) {
  test(`startup registration gates authentication (${outcome})`, async () => {
    const info = { sessionId: 'test', pid: process.pid, port: 12345, protocolVersion: 4 };
    const { RustSidecarRuntimeBackend } = loadSource('src/Runtime/backend/runtimeBackend.ts', {
      '../sessions/sessionRegistryKey': { readSessionConnection: async () => info },
    });
    const backend = new RustSidecarRuntimeBackend('unused');
    let registrations = 0, connections = 0, release;
    const gate = new Promise(resolve => { release = resolve; });
    const socket = { destroy() {} };
    backend.connectSocket = async () => { connections++; return socket; };
    backend.waitForRuntimeState = async value => value;
    const state = { reconnectInfo: { sessionId: 'test' }, attachGeneration: 1,
      startup: Promise.resolve({ persistent: outcome !== 'ephemeral', runtime: info }),
      registerRuntime: async () => {
        registrations++;
        if (outcome === 'pending') await gate;
        if (outcome === 'failed' || (outcome === 'transient' && registrations === 1)) throw Error('registration unavailable');
      },
    };
    const operation = backend.connectSocketWithRetry(state, 1);
    if (outcome === 'pending') {
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(connections, 0);
      assert.equal(state.hostConnected, undefined);
      release();
    }
    if (outcome === 'failed') {
      await assert.rejects(operation, /registration unavailable/);
      assert.equal(registrations, 3);
      assert.equal(connections, 0);
    } else {
      assert.equal(await operation, socket);
      assert.equal(registrations, outcome === 'ephemeral' ? 0 : outcome === 'transient' ? 2 : 1);
      assert.equal(connections, 1);
    }
  });
}

test('an ephemeral startup retains its operation credential across a transient handshake failure', async t => {
  const { RustSidecarRuntimeBackend } = loadSource('src/Runtime/backend/runtimeBackend.ts', {
    '../sessions/sessionRegistryKey': { isSessionRegistryIdentity: () => true,
      readSessionCredential: async () => assert.fail('ephemeral startup has no broker') },
  });
  let connections = 0;
  const nonce = Buffer.alloc(32, 22);
  const port = await startServer(t, socket => {
    if (++connections === 1) return socket.destroy();
    socket.write(frame(22, nonce));
    socket.once('data', proof => socket.write(frame(24, mac('rconsole-backend-server-v2', nonce, proof.subarray(12, 44)))));
  });
  const backend = new RustSidecarRuntimeBackend('unused');
  const credential = Buffer.from(token);
  const state = { attachGeneration: 1, explicitClose: false, initialCredential: credential };
  const socket = await connectFixture(backend, state, { port, protocolVersion: 4 });
  socket.destroy(); credential.fill(0);
  assert.equal(connections, 2);
});

test('an invalid authentication proof fails without another automatic connection', async t => {
  let reads = 0, connections = 0;
  const { RustSidecarRuntimeBackend } = loadSource('src/Runtime/backend/runtimeBackend.ts', {
    '../sessions/sessionRegistryKey': { isSessionRegistryIdentity: () => true,
      readSessionCredential: async () => { reads++; return Buffer.from(token); } },
  });
  const port = await startServer(t, socket => {
    connections++;
    socket.write(frame(22, Buffer.alloc(32, 23)));
    socket.once('data', () => socket.write(frame(24, Buffer.alloc(32, 99))));
  });
  await assert.rejects(connectFixture(new RustSidecarRuntimeBackend('unused'),
    { attachGeneration: 1, explicitClose: false }, { port, protocolVersion: 4 }), /identity verification failed/);
  assert.equal(reads, 1); assert.equal(connections, 1);
});

function greeting(pid = process.pid, version = 4) {
  const ready = Buffer.alloc(12); ready.writeUInt32LE(version);
  const state = Buffer.alloc(6); state.writeUInt32LE(pid); state[5] = 1;
  return Buffer.concat([frame(1, ready), frame(2, Buffer.alloc(8)), frame(20, state)]);
}

for (const fault of ['closed', 'protocol', 'identity']) test(`runtime state confirmation handles ${fault} before exposing IPC`, async t => {
  let connections = 0;
  const backlog = frame(8, Buffer.from([0, 65]));
  const port = await startServer(t, socket => {
    connections++;
    if (fault === 'closed' && connections === 1) return socket.end();
    socket.write(Buffer.concat([backlog, greeting(fault === 'identity' ? process.pid + 1 : process.pid, fault === 'protocol' ? 999 : 4)]));
  });
  const info = { sessionId: 'test', pid: process.pid, port, protocolVersion: 4 };
  const { RustSidecarRuntimeBackend } = loadSource('src/Runtime/backend/runtimeBackend.ts', {
    '../sessions/sessionRegistryKey': { readSessionConnection: async () => info },
  });
  const backend = new RustSidecarRuntimeBackend('unused');
  backend.connectSocket = async () => net.createConnection({ host: '127.0.0.1', port });
  const result = backend.connectSocketWithRetry({ reconnectInfo: info, attachGeneration: 1 }, 1);
  if (fault !== 'closed') {
    await assert.rejects(result, fault === 'protocol' ? /protocol version/ : /identity mismatch/);
    assert.equal(connections, 1);
  } else {
    const socket = await result;
    t.after(() => socket.destroy());
    assert.equal(connections, 2);
    const buffered = once(socket, 'data'); socket.resume();
    assert.deepEqual((await buffered)[0], Buffer.concat([backlog, greeting()]));
  }
});

test('authenticated IPC missing a live session state times out and closes the socket', async t => {
  const port = await startServer(t, () => {});
  const socket = net.createConnection({ host: '127.0.0.1', port });
  await once(socket, 'connect');
  const { RustSidecarRuntimeBackend } = loadSource('src/Runtime/backend/runtimeBackend.ts');
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const waiting = new RustSidecarRuntimeBackend('unused').waitForRuntimeState(socket, process.pid);
  t.mock.timers.tick(3000);
  await assert.rejects(waiting, /session-state confirmation timed out/);
  assert.equal(socket.destroyed, true);
});

for (const stage of ['metadata', 'credential']) test(`broker identity rejection at ${stage} stops retries`, async () => {
  let reads = 0;
  const info = { sessionId: 'test', pid: process.pid, port: 1234, protocolVersion: 4 };
  const { RustSidecarRuntimeBackend } = loadSource('src/Runtime/backend/runtimeBackend.ts', {
    './backendAuthentication': { BackendAuthenticationError },
    '../sessions/sessionRegistryKey': {
      isSessionRegistryIdentity: () => true,
      readSessionConnection: async () => { if (stage === 'metadata') { reads++; throw new BackendAuthenticationError('broker identity mismatch'); } return info; },
      readSessionCredential: async () => { reads++; throw new BackendAuthenticationError('broker identity mismatch'); },
    },
  });
  await assert.rejects(new RustSidecarRuntimeBackend('unused').connectSocketWithRetry({ reconnectInfo: info, attachGeneration: 1 }, 1), /broker identity mismatch/);
  assert.equal(reads, 1);
});
