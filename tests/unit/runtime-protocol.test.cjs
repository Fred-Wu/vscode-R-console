const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { test } = require("node:test");
const { RustSidecarRuntimeBackend } = require("../helpers/load-source.cjs")("src/Runtime/backend/runtimeBackend.ts");

for (const protocolVersion of [undefined, 1, 2, 3, 5]) {
  test(`rejects incompatible saved protocol ${protocolVersion} before connecting`, () => {
    const backend = new RustSidecarRuntimeBackend("unused");
    assert.throws(() => backend.reconnect({
      sessionId: "old", port: 12345, authToken: "a".repeat(64), protocolVersion,
    }), /protocol version .* incompatible/);
  });

  test(`rejects incompatible broker protocol ${protocolVersion}`, async () => {
    const { RustSidecarRuntimeBackend: Backend } = require("../helpers/load-source.cjs")("src/Runtime/backend/runtimeBackend.ts", {
      "../sessions/sessionRegistryKey": { readSessionConnection: async () => ({ protocolVersion }) },
    });
    await assert.rejects(new Backend("unused").resolveReconnectInfo({ reconnectInfo: { sessionId: "test" } }),
      /protocol version .* incompatible/);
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

test('losing an authenticated connection to a surviving runtime reports failure, not exit', async () => {
  const backend = new RustSidecarRuntimeBackend('unused');
  const session = backend.reconnect({ sessionId: '33333333-3333-3333-3333-333333333333',
    pid: process.pid, port: 12345, protocolVersion: 4 });
  const socket = Object.assign(new EventEmitter(), { destroyed: false, resume() {}, destroy() { this.destroyed = true; } });
  backend.connectSocketWithRetry = async () => socket;
  const errors = [], exits = [];
  backend.attach(session, { onError: error => errors.push(error), onExit: code => exits.push(code) });
  await new Promise(resolve => setImmediate(resolve));
  const info = Buffer.concat([string('embedded-r-host'), u32(1), string('session-control')]);
  socket.emit('data', Buffer.concat([frame(1, Buffer.concat([u32(4), info])), frame(2, info)]));
  assert.ok(backend.getReconnectInfo(session));
  socket.emit('close');
  await new Promise(resolve => setTimeout(resolve, 150));
  assert.equal(errors.length, 1);
  assert.deepEqual(exits, []);
  assert.equal(backend.isAlive(session), true);
  assert.equal(backend.getReconnectInfo(session)?.sessionId, session.sessionId);
  assert.equal(backend.canUseSessionCommands(session), false);
  backend.detach(session);
});

for (const outcome of ['exits', 'detach', 'reattach']) test(`a socket close followed by ${outcome} does not report a stale connection failure`, async t => {
  const { spawn } = require('node:child_process');
  const { once } = require('node:events');
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  t.after(() => child.kill());
  await once(child, 'spawn');
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const backend = new RustSidecarRuntimeBackend('unused');
  const session = backend.reconnect({ sessionId: '55555555-5555-5555-5555-555555555555',
    pid: child.pid, port: 12345, protocolVersion: 4 });
  const socket = Object.assign(new EventEmitter(), { resume() {}, destroy() {} });
  backend.connectSocketWithRetry = async () => socket;
  const errors = [], exits = [];
  const handlers = { onError: error => errors.push(error), onExit: code => exits.push(code) };
  backend.attach(session, handlers);
  await new Promise(resolve => setImmediate(resolve));
  backend.handleSessionControlEvent(backend.sessionStates.get(session), { type: 'host-connected', capabilities: ['session-control'] });
  socket.emit('close');
  if (outcome === 'exits') { const exited = once(child, 'exit'); child.kill(); await exited; }
  if (outcome === 'detach') backend.detach(session);
  if (outcome === 'reattach') backend.attach(session, handlers);
  t.mock.timers.tick(100);
  assert.deepEqual(errors, []);
  assert.deepEqual(exits, outcome === 'exits' ? [0] : []);
  backend.detach(session);
});
