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
function greeting(pid, protocolVersion = 1, capabilities = ["shutdown"]) {
  return Buffer.concat([
    frame(1, Buffer.concat([u32(protocolVersion), string("embedded-r-host"), u32(capabilities.length), ...capabilities.map(string)])),
    frame(20, Buffer.concat([u32(pid), Buffer.from([0, 1])])),
  ]);
}

function fixture(t, { platform = "win32", processName = "R_CONSOLE_HOST", reusedPid = false, environmentMatches = true, currentVersion = 2, protocolVersion, windowsLookupError, windowsIdentity, forbidHistoricalReads = false } = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "rconsole-old-process-test-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const entry = session({ legacy: protocolVersion === undefined || protocolVersion === 1, pid: 4242,
    ...(protocolVersion !== undefined && { protocolVersion }) });
  const registry = loadSource("src/Runtime/sessions/persistentSessionRegistry.ts", {
    "../backend/backendProtocol": { BACKEND_PROTOCOL_VERSION: currentVersion },
  });
  const bootstrap = path.join(directory, `r-console-session-${entry.terminal.runtime.sessionId}.json`);
  const writeBootstrap = () => fs.writeFileSync(bootstrap, JSON.stringify({ pid: 4242, port: entry.terminal.runtime.port, protocolVersion }));
  writeBootstrap();
  let alive = true;
  const historicalReads = [];
  const expectedEnvironment = `VSC_R_BACKEND_SESSION_FILE=${environmentMatches ? bootstrap : "/different-session.json"}`;
  const api = loadSource("src/Runtime/sessions/legacySession.ts", {
    os: { tmpdir: () => directory },
    fs: { ...fs, promises: { ...fs.promises,
      readlink: async () => `/bin/${processName}`,
      readFile: async (file, encoding) => {
        historicalReads.push(file);
        if (forbidHistoricalReads) throw new Error("Historical metadata must not be read");
        return file === "/proc/4242/environ" ? expectedEnvironment + "\0" : fs.promises.readFile(file, encoding);
      },
      stat: async file => {
        historicalReads.push(file);
        if (forbidHistoricalReads) throw new Error("Bootstrap metadata must not be inspected");
        return fs.promises.stat(file);
      },
    } },
    child_process: { execFile: (_file, args, options, callback) => {
      if (platform === "win32") {
        if (forbidHistoricalReads && args.some(arg => arg.includes('StartTime'))) historicalReads.push('process creation time');
        assert.equal(options.windowsHide, true);
        assert.ok(options.signal instanceof AbortSignal);
        if (windowsLookupError) return callback(windowsLookupError);
        callback(null, { stdout: JSON.stringify(windowsIdentity ?? { name: processName, startedMs: reusedPid ? Date.now() + 10000 : 1 }) });
      } else {
        if (args.includes('eww')) historicalReads.push('process environment');
        callback(null, { stdout: args.includes("comm=") ? `/bin/${processName}\n` : `${processName} ${expectedEnvironment}\n` });
      }
    } },
    "./persistentSessionRegistry": { ...registry, isProcessAlive: () => alive },
  }, { "process.platform": JSON.stringify(platform) });
  return { ...api, entry, bootstrap, writeBootstrap, historicalReads, stop: () => { alive = false; } };
}

for (const platform of ["win32", "linux", "darwin"]) {
  test(`checks the old backend's process identity (${platform})`, async (t) => {
    const f = fixture(t, { platform });
    assert.equal((await f.inspectUnauthenticatedSession(f.entry)).state, "verified");
  });
}

for (const options of [
  { platform: "linux", environmentMatches: false }, { platform: "darwin", environmentMatches: false },
]) {
  test(`refuses a reused PID or different process/session: ${JSON.stringify(options)}`, async (t) => {
    const f = fixture(t, options);
    assert.equal((await f.inspectUnauthenticatedSession(f.entry)).state, "unverified");
    await assert.rejects(f.closeLegacySession(f.entry));
  });
}

for (const options of [
  { processName: "unrelated-app" }, { reusedPid: true },
  { platform: "linux", processName: "unrelated-app" }, { platform: "darwin", processName: "unrelated-app" },
]) {
  test(`identifies a replaced process without contacting it: ${JSON.stringify(options)}`, async t => {
    const f = fixture(t, options);
    assert.equal((await f.inspectUnauthenticatedSession(f.entry)).state, "unverified");
    await assert.rejects(f.closeLegacySession(f.entry));
    if (!options.reusedPid) {
      fs.rmSync(f.bootstrap);
      assert.equal((await f.inspectUnauthenticatedSession(f.entry)).state, "unverified", "reboot may remove bootstrap files");
      await assert.rejects(f.closeLegacySession(f.entry));
    }
  });
}

for (const windowsIdentity of [{}, { name: "" }, { name: "R_CONSOLE_HOST", startedMs: null }]) {
  test(`incomplete process metadata cannot prove replacement: ${JSON.stringify(windowsIdentity)}`, async t => {
    const f = fixture(t, { windowsIdentity });
    assert.equal((await f.inspectUnauthenticatedSession(f.entry)).state, "unverified");
    await assert.rejects(f.closeLegacySession(f.entry));
  });
}

test("Windows cleanup distinguishes a lookup timeout from a PowerShell launch failure", async t => {
  for (const [code, reason] of [
    ["ABORT_ERR", /PowerShell timed out after 15 seconds/],
    ["ENOENT", /PowerShell failed \(ENOENT\)/],
  ]) {
    const f = fixture(t, { windowsLookupError: Object.assign(new Error(), { code }) });
    const status = await f.inspectUnauthenticatedSession(f.entry);
    assert.equal(status.state, "unverified");
    assert.match(status.reason, reason);
    await assert.rejects(f.closeLegacySession(f.entry), reason);
  }
});

test("missing or mismatched bootstrap information never triggers shutdown", async (t) => {
  const f = fixture(t);
  fs.writeFileSync(f.bootstrap, JSON.stringify({ pid: 4242, port: 54321 }));
  assert.equal((await f.inspectUnauthenticatedSession(f.entry)).state, "unverified");
  await assert.rejects(f.closeLegacySession(f.entry));
  fs.rmSync(f.bootstrap);
  assert.equal((await f.inspectUnauthenticatedSession(f.entry)).state, "unverified");
  f.stop();
  assert.equal((await f.inspectUnauthenticatedSession(f.entry)).state, "stopped");
  await f.closeLegacySession(f.entry);
});

test("unversioned authentication records cannot use protocol 1 shutdown", async (t) => {
  const f = fixture(t);
  for (const token of ["a".repeat(64), "", null]) {
    f.entry.terminal.runtime.authToken = token;
    await assert.rejects(f.closeLegacySession(f.entry), /older protocol version/);
  }
});

async function endpoint(t, f, bytes, resetOnShutdown = false) {
  const received = [];
  const sockets = new Set();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on("error", () => {});
    socket.on("data", (data) => {
      received.push(data);
      f.stop();
      if (resetOnShutdown) socket.resetAndDestroy(); else socket.end();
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

test("confirmed cleanup sends only shutdown to the matching old backend", async (t) => {
  const f = fixture(t);
  const received = await endpoint(t, f, greeting(4242));
  await f.closeLegacySession(f.entry);
  assert.deepEqual(Buffer.concat(received), frame(17, Buffer.alloc(0)));
});

test("a Windows-style connection reset after shutdown succeeds only once the process exits", async (t) => {
  const f = fixture(t);
  const received = await endpoint(t, f, greeting(4242), true);
  await f.closeLegacySession(f.entry);
  assert.deepEqual(Buffer.concat(received), frame(17, Buffer.alloc(0)));
});

for (const [name, bytes] of [
  ["different backend PID", greeting(4243)],
  ["modern authentication challenge", frame(22, Buffer.alloc(32))],
  ["different protocol version", greeting(4242, 2)],
]) {
  test(`does not send shutdown after ${name}`, async (t) => {
    const f = fixture(t);
    const received = await endpoint(t, f, bytes);
    await assert.rejects(f.closeLegacySession(f.entry));
    assert.deepEqual(received, []);
  });
}

test("process identity is rechecked after confirmation, before connecting", async (t) => {
  const f = fixture(t);
  assert.equal((await f.inspectUnauthenticatedSession(f.entry)).state, "verified");
  fs.writeFileSync(f.bootstrap, JSON.stringify({ pid: 9999, port: 12345 }));
  await assert.rejects(f.closeLegacySession(f.entry), /no longer matches/);
});

async function authenticatedEndpoint(t, f, { forgedProof = false, liveVersion = f.entry.terminal.runtime.protocolVersion, livePid = 4242, liveCapabilities } = {}) {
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
        socket.end();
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
    const f = fixture(t, { protocolVersion: 2, currentVersion: 3, forbidHistoricalReads: true });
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
  const received = await endpoint(t, f, greeting(4242));
  await assert.rejects(f.closeLegacySession(f.entry));
  assert.deepEqual(received, []);
});

for (const platform of ['win32', 'linux', 'darwin']) {
  for (const bootstrapState of ['missing', 'malformed']) {
    test(`authenticated shutdown ignores ${bootstrapState} bootstrap and environment (${platform})`, async t => {
      const f = fixture(t, { platform, protocolVersion: 2, currentVersion: 4,
        environmentMatches: false, reusedPid: true, forbidHistoricalReads: true });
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
  const f = fixture(t, { protocolVersion: 2, currentVersion: 4, forbidHistoricalReads: true,
    windowsLookupError: Object.assign(new Error('lookup denied'), { code: 'EACCES' }) });
  const commands = await authenticatedEndpoint(t, f);
  await f.closeLegacySession(f.entry);
  assert.deepEqual(Buffer.concat(commands), frame(17, Buffer.alloc(0)));
  assert.deepEqual(f.historicalReads, []);
});

test('unavailable OS inspection never permits shutdown without a valid mutual-authentication proof', async t => {
  const f = fixture(t, { protocolVersion: 2, currentVersion: 4, forbidHistoricalReads: true,
    windowsLookupError: Object.assign(new Error('lookup denied'), { code: 'EACCES' }) });
  const commands = await authenticatedEndpoint(t, f, { forgedProof: true });
  const original = fs.readFileSync(f.bootstrap);
  await assert.rejects(f.closeLegacySession(f.entry), /identity verification failed/);
  assert.deepEqual(commands, []);
  assert.deepEqual(f.historicalReads, []);
  assert.deepEqual(fs.readFileSync(f.bootstrap), original);
});
