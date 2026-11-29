const assert = require("node:assert/strict");
const { createHmac } = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const net = require("node:net");
const { once } = require("node:events");
const { test } = require("node:test");
const loadSource = require("../helpers/load-source.cjs");
const { authenticateBackendSocket, BackendAuthenticationError, BACKEND_AUTH_TIMEOUT_MS } =
  loadSource("src/Runtime/backendAuthentication.ts");

const token = "0123456789abcdef".repeat(4);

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
  return createHmac("sha256", Buffer.from(token, "ascii"))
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
  return authenticateBackendSocket(socket, token, 400);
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
  assert.equal(observedProof.includes(Buffer.from(token)), false, "the reusable secret must stay private");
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
  await assert.rejects(authenticateBackendSocket(socket, token, 50), /timed out/);
});

test("transport closure is retryable but forged server identity is fatal", () => {
  assert.equal(new BackendAuthenticationError("disconnected", true).retryable, true);
  assert.equal(new BackendAuthenticationError("forged server proof").retryable, false);
});

test("runtime backend retries a transient closed handshake without trusting an invalid proof", async (t) => {
  const credentials = [];
  const { RustSidecarRuntimeBackend } = loadSource("src/Runtime/runtimeBackend.ts", {
    "./sessionRegistryKey": { isSessionRegistryIdentity: () => true, readSessionCredential: async () => {
      const copy = Buffer.from(token, "ascii"); credentials.push(copy); return copy;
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
  const info = { sessionId: "transient", port, authToken: token, protocolVersion: 4 };
  const state = { child: undefined, attachGeneration: 1, explicitClose: false, authToken: token };
  const socket = await backend.connectSocketWithRetry(state, info, 1);
  assert.ok(credentials.every(copy => copy.every(byte => byte === 0)));
  assert.ok(connections >= 2, "a prematurely closed socket must not permanently prevent reconnection");
  socket.destroy();
});

for (const outcome of ["success", "forged proof", "closed connection"]) {
  test(`runtime credential is reacquired and erased after ${outcome}`, async t => {
    const copies = [];
    const { RustSidecarRuntimeBackend } = loadSource("src/Runtime/runtimeBackend.ts", {
      "./sessionRegistryKey": { isSessionRegistryIdentity: () => true, readSessionCredential: async () => {
        const copy = Buffer.from(token, "ascii"); copies.push(copy); return copy;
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
    const handle = backend.reconnect({ ...info, authToken: token });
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
  const copy = Buffer.from(token, "ascii");
  const { RustSidecarRuntimeBackend } = loadSource("src/Runtime/runtimeBackend.ts", {
    "./sessionRegistryKey": { isSessionRegistryIdentity: () => true, readSessionCredential: () => {
      started(); return new Promise(resolve => { release = resolve; });
    } },
    net: { createConnection: () => assert.fail("cancelled authentication must not open a socket") },
  });
  const backend = new RustSidecarRuntimeBackend("unused");
  const state = { attachGeneration: 1, explicitClose: false };
  const connecting = backend.connectSocketWithRetry(state, { sessionId: "test", port: 12345, protocolVersion: 4 }, 1);
  await pending;
  state.attachGeneration++;
  release(copy);
  await assert.rejects(connecting, /cancelled/);
  assert.ok(copy.every(byte => byte === 0));
});

test('reattachment retries unavailable credentials and eventually authenticates', async t => {
  let reads = 0;
  const { RustSidecarRuntimeBackend } = loadSource('src/Runtime/runtimeBackend.ts', {
    './sessionRegistryKey': { isSessionRegistryIdentity: () => true, readSessionCredential: async () => {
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
  const socket = await backend.connectSocketWithRetry({ attachGeneration: 1, explicitClose: false },
    { sessionId: 'test', pid: process.pid, port, protocolVersion: 4 }, 1);
  socket.destroy(); assert.equal(reads, 3);
});

test('broker retries are bounded and cancellation stops metadata retries', async () => {
  let reads = 0;
  const { RustSidecarRuntimeBackend } = loadSource('src/Runtime/runtimeBackend.ts', {
    './sessionRegistryKey': { isSessionRegistryIdentity: () => true,
      readSessionCredential: async () => { reads++; throw new Error('unavailable'); },
      readSessionConnection: async () => { reads++; throw new Error('unavailable'); } },
  });
  const backend = new RustSidecarRuntimeBackend('unused');
  const state = { attachGeneration: 1, explicitClose: false, reconnectInfo: { sessionId: 'test', pid: process.pid } };
  await assert.rejects(backend.connectSocketWithRetry(state, { protocolVersion: 4 }, 1, Date.now() - 1), /temporarily unavailable/);
  assert.equal(reads, 1);
  const pending = backend.resolveReconnectInfo(state);
  state.attachGeneration++;
  await assert.rejects(pending, /cancelled/);
  assert.equal(reads, 2);
});

test('connection metadata retrieval retries before surfacing an attach failure', async () => {
  let reads = 0;
  const info = { sessionId: 'test', pid: process.pid, port: 12345, protocolVersion: 4 };
  const { RustSidecarRuntimeBackend } = loadSource('src/Runtime/runtimeBackend.ts', {
    './sessionRegistryKey': { readSessionConnection: async () => {
      if (++reads === 1) throw new Error('temporarily unavailable'); return info;
    } },
  });
  const backend = new RustSidecarRuntimeBackend('unused');
  assert.deepEqual(await backend.resolveReconnectInfo({ reconnectInfo: info, attachGeneration: 1 }), info);
  assert.equal(reads, 2);
});

test('an ephemeral startup retains its operation credential across a transient handshake failure', async t => {
  const { RustSidecarRuntimeBackend } = loadSource('src/Runtime/runtimeBackend.ts', {
    './sessionRegistryKey': { isSessionRegistryIdentity: () => true,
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
  const socket = await backend.connectSocketWithRetry(state, { port, protocolVersion: 4 }, 1);
  socket.destroy(); credential.fill(0);
  assert.equal(connections, 2);
});

test('an invalid authentication proof fails without another automatic connection', async t => {
  let reads = 0, connections = 0;
  const { RustSidecarRuntimeBackend } = loadSource('src/Runtime/runtimeBackend.ts', {
    './sessionRegistryKey': { isSessionRegistryIdentity: () => true,
      readSessionCredential: async () => { reads++; return Buffer.from(token); } },
  });
  const port = await startServer(t, socket => {
    connections++;
    socket.write(frame(22, Buffer.alloc(32, 23)));
    socket.once('data', () => socket.write(frame(24, Buffer.alloc(32, 99))));
  });
  await assert.rejects(new RustSidecarRuntimeBackend('unused').connectSocketWithRetry(
    { attachGeneration: 1, explicitClose: false }, { port, protocolVersion: 4 }, 1), /identity verification failed/);
  assert.equal(reads, 1); assert.equal(connections, 1);
});
