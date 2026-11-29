const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { test } = require("node:test");
const { RustSidecarRuntimeBackend } = require("../helpers/load-source.cjs")("src/Runtime/runtimeBackend.ts");

for (const protocolVersion of [undefined, 1, 2, 3, 5]) {
  test(`rejects incompatible saved protocol ${protocolVersion} before connecting`, () => {
    const backend = new RustSidecarRuntimeBackend("unused");
    assert.throws(() => backend.reconnect({
      sessionId: "old", port: 12345, authToken: "a".repeat(64), protocolVersion,
    }), /protocol version .* incompatible/);
  });

  test(`rejects incompatible broker protocol ${protocolVersion}`, async () => {
    let reads = 0;
    const { RustSidecarRuntimeBackend: Backend } = require("../helpers/load-source.cjs")("src/Runtime/runtimeBackend.ts", {
      "./sessionRegistryKey": { readSessionConnection: async () => { reads++; return { protocolVersion }; } },
    });
    await assert.rejects(new Backend("unused").connectSocketWithRetry({ reconnectInfo: { sessionId: "test" }, attachGeneration: 1 }, 1),
      /protocol version .* incompatible/);
    assert.equal(reads, 1);
  });
}

function u32(value) { const bytes = Buffer.alloc(4); bytes.writeUInt32LE(value); return bytes; }
function string(value) { const bytes = Buffer.from(value); return Buffer.concat([u32(bytes.length), bytes]); }
function frame(kind, payload) {
  const header = Buffer.alloc(12);
  header.writeUInt32LE(payload.length); header.writeUInt16LE(kind, 4);
  return Buffer.concat([header, payload]);
}

test("ephemeral sessions accept commands but never export reconnect credentials", async () => {
  const backend = new RustSidecarRuntimeBackend("unused");
  const session = backend.reconnect({ sessionId: "11111111-1111-1111-1111-111111111111", port: 12345,
    pid: process.pid, protocolVersion: 4, authToken: "a".repeat(64) });
  const socket = Object.assign(new EventEmitter(), {
    destroyed: false, resume() {}, destroy() { this.destroyed = true; },
  });
  backend.resolveReconnectInfo = async state => state.reconnectInfo;
  backend.connectSocketWithRetry = async () => socket;
  backend.attach(session, {});
  assert.equal(backend.getReconnectInfo(session), undefined, "wait for capability negotiation");
  await new Promise(resolve => setImmediate(resolve));
  const info = Buffer.concat([string("embedded-r-host"), u32(2), string("session-control"), string("ephemeral-session")]);
  socket.emit("data", Buffer.concat([frame(1, Buffer.concat([u32(4), info])), frame(2, info)]));
  assert.equal(backend.hasCapability(session, "ephemeral-session"), true);
  assert.equal(backend.canUseSessionCommands(session), true);
  assert.equal(backend.getReconnectInfo(session), undefined);
  backend.detach(session);
});

for (const protocolVersion of [1, 2, 3, 4, 5]) {
  test(`validates live protocol ${protocolVersion} before enabling session commands`, async () => {
    const backend = new RustSidecarRuntimeBackend("unused");
    const session = backend.reconnect({
      sessionId: "22222222-2222-2222-2222-222222222222", pid: process.pid, port: 12345, protocolVersion: 4, authToken: "a".repeat(64),
    });
    const socket = Object.assign(new EventEmitter(), {
      destroyed: false, resume() {}, destroy() { this.destroyed = true; },
    });
    backend.resolveReconnectInfo = async state => state.reconnectInfo;
  backend.connectSocketWithRetry = async () => socket;
    const errors = [];
    const controls = [];
    backend.attach(session, { onError: error => errors.push(error), onControl: event => controls.push(event) });
    await new Promise(resolve => setImmediate(resolve));
    const info = Buffer.concat([string("embedded-r-host"), u32(1), string("session-control")]);
    const greeting = Buffer.concat([frame(1, Buffer.concat([u32(protocolVersion), info])), frame(2, info)]);
    // The version frame can be split across network packets.
    socket.emit("data", greeting.subarray(0, 15));
    assert.equal(backend.canUseSessionCommands(session), false);
    socket.emit("data", greeting.subarray(15));
    assert.equal(backend.canUseSessionCommands(session), protocolVersion === 4);
    assert.equal(socket.destroyed, protocolVersion !== 4);
    assert.equal(errors.length, protocolVersion === 4 ? 0 : 1);
    assert.equal(controls.length, protocolVersion === 4 ? 2 : 0);
    backend.detach(session);
  });
}
