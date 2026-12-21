const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { once } = require("node:events");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");
const { test } = require("node:test");
const loadSource = require("../helpers/load-source.cjs");
const { runPowerShell } = require("../helpers/run-powershell.cjs");
const runtimeHostPath = path.resolve(__dirname, "../../bundled/bin/R_CONSOLE_HOST.exe");

const windows = process.platform === "win32";
const workspace = { revision: 1, search: [".GlobalEnv"], globalenv: {} };
const attach = { jsonrpc: "2.0", method: "attach", params: {
  protocol_version: 1, session_id: "stable-r-session", host: "test-host",
  sess_version: "0.1.0", pid: 123, tempdir: "/tmp/R", wd: "/workspace",
} };
const attachV2 = { jsonrpc: "2.0", method: "attach", params: {
  protocol_version: 2, interactive_token: "opaque-value",
  session_id: "protocol-2-session", host: "test-host",
  sess_version: "0.2.0", pid: 456, tempdir: "/tmp/R2", wd: "/workspace",
} };
const send = (socket, message) => socket.write(`${JSON.stringify(message)}\n`);

async function waitFor(predicate) {
  const deadline = Date.now() + 3000;
  while (!predicate()) {
    assert.ok(Date.now() < deadline, "Timed out waiting for session traffic");
    await delay(5);
  }
}

function readMessages(socket, listener) {
  let buffer = "";
  socket.setEncoding("utf8");
  socket.on("data", (chunk) => {
    buffer += chunk;
    let end;
    while ((end = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, end);
      buffer = buffer.slice(end + 1);
      listener(JSON.parse(line));
    }
  });
}

async function upstream(t) {
  const endpoint = process.platform === "win32"
    ? `\\\\.\\pipe\\vrc-test-${randomUUID()}`
    : path.join(os.tmpdir(), `vrc-${randomUUID().slice(0, 8)}.sock`);
  const sockets = [];
  const messages = [];
  const server = net.createServer((socket) => {
    sockets.push(socket);
    readMessages(socket, (message) => messages.push(message));
  });
  server.listen(endpoint);
  await once(server, "listening");
  t.after(async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise((resolve) => server.close(resolve));
  });
  return { endpoint, sockets, messages };
}

async function connectR(t, endpoint) {
  const socket = net.createConnection(endpoint);
  t.after(() => socket.destroy());
  const messages = [];
  readMessages(socket, (message) => messages.push(message));
  await once(socket, "connect");
  return { socket, messages };
}

function integrationFixture(t, info, overrides = {}, mocks = {}) {
  const activations = [];
  const activationOptions = [];
  const warnings = [];
  const commands = [];
  const preparations = [];
  const terminalIntegrations = new Map();
  const connectionListeners = new Set();
  let discoveries = 0;
  const settings = { emulateRStudioAPI: false };
  const session = {
    getConnectionInfo: async () => { discoveries++; return info; },
    prepareAttachment: async ({ connection, autoActivate }) => {
      assert.equal(autoActivate, false, "console-owned terminals must avoid native PID association");
      const preparation = {
        scriptPath: `/prepared/${preparations.length + 1}.R`,
        command: `source("/prepared/${preparations.length + 1}.R")`,
        attachmentId: `prep-${preparations.length + 1}`,
        endpoint: connection.endpoint,
        disposed: false,
        dispose() { this.disposed = true; },
      };
      preparations.push(preparation);
      return preparation;
    },
    getSessionReference: (sessionId) => ({
      sessionId, connectionId: `conn-${sessionId}`,
      attachmentId: preparations.at(-1)?.attachmentId,
    }),
    onDidChangeSessionConnection: (listener) => {
      connectionListeners.add(listener);
      return { dispose: () => connectionListeners.delete(listener) };
    },
    registerTerminalIntegration: (terminal, integration) => {
      if (terminalIntegrations.has(terminal)) { throw new Error("duplicate registration"); }
      terminalIntegrations.set(terminal, integration);
      return { dispose: () => terminalIntegrations.delete(terminal) };
    },
    activate: async (id, options) => {
      activations.push(id);
      activationOptions.push(options);
      return true;
    },
    ...overrides,
  };
  const extension = { isActive: false, activate: async () => ({ session }) };
  const { SessVscodeRIntegration, proxiesByRuntimeSession, preparationsByRuntimeSession } = loadSource("src/Runtime/VSCR/sess/integration.ts", {
    ...mocks,
    vscode: {
      extensions: { getExtension: () => extension },
      workspace: { getConfiguration: () => ({ get: (key) =>
        key === "session.emulateRStudioAPI" ? settings.emulateRStudioAPI : false }) },
      window: { showWarningMessage: (message) => warnings.push(message) },
    },
  }, {}, ['proxiesByRuntimeSession', 'preparationsByRuntimeSession']);
  const host = {
    extensionPath: path.resolve(__dirname, "../.."),
    onSessionDataChanged: () => {},
    mode: "ready", promptReady: true, promptKind: "main", activeSubmission: null,
    submissionPending: false, inputState: { text: "" },
    clearPromptRenderTimer: () => {}, clearInputRender: () => {},
    runtimeBackend: {
      getPid: () => undefined,
      canUseSessionCommands: () => true,
      inspectMemberNames: async (_runtime, query) => {
        assert.deepEqual(query, { root: ".GlobalEnv", target: "workspace", steps: [] });
        return { status: "workspace", data: workspace };
      },
      sendSessionCommand: (_runtime, command) => { commands.push(command); return true; },
    },
  };
  const integrations = [];
  const create = (runtimeHost = host) => {
    const integration = new SessVscodeRIntegration(runtimeHost);
    integrations.push(integration);
    return integration;
  };
  t.after(() => integrations.forEach((integration) => integration.handleRuntimeExit()));
  return { create, host, extension, settings, activations, activationOptions, warnings, commands, preparations,
    terminalIntegrations, proxiesByRuntimeSession, preparationsByRuntimeSession,
    emitConnection: (change) => { for (const listener of connectionListeners) listener(change); },
    discoveries: () => discoveries };
}

for (const restored of [false, true]) {
test(`verified permanent closure disposes the ${restored ? 'reattached' : 'original'} sess proxy only after shutdown succeeds`, async t => {
  const { createTerminal, deferred } = require('../helpers/submission-terminal.cjs');
  const { SessionAttachment } = loadSource('src/Runtime/sessions/sessionAttachment.ts');
  const { terminal } = createTerminal();
  const upstreamServer = await upstream(t);
  const fixture = integrationFixture(t, { endpoint: upstreamServer.endpoint });
  terminal.extensionPath = path.resolve(__dirname, '../..');
  const handle = { sessionId: randomUUID() };
  terminal.rProcess = handle;
  terminal.attachment = new SessionAttachment(false);
  terminal.attachment.runtimeReady = true;
  terminal.attachment.ready();
  let integration = fixture.create(terminal.runtimeHostAdapter);
  await integration.prepareStart({});
  integration.afterRuntimeStarted();
  const proxy = integration.proxy;
  const server = proxy.server;
  const endpoint = proxy.getPipePath();
  const client = await connectR(t, endpoint);
  send(client.socket, attach);
  await waitFor(() => proxy.isConnected() && upstreamServer.messages.length > 0);
  if (restored) {
    integration.disposeUi();
    integration = fixture.create(terminal.runtimeHostAdapter);
    integration.attachRuntime();
    if (windows) integration.handleRuntimeState();
    integration.setActive(true);
    await waitFor(() => integration.proxy === proxy);
  }
  const runtime = loadSource('src/Terminal/rTerminal/runtime.ts', {
    vscode: {}, '../../Runtime/VSCR': { getVscodeRIntegration: () => integration },
  });
  const { RTerminal } = loadSource('src/Terminal/rTerminal.ts', {
    vscode: { EventEmitter: class {} }, './rTerminal/lang': {}, './rTerminal/runtime': runtime,
  });
  Object.setPrototypeOf(terminal, RTerminal.prototype);
  terminal.rHistory.dispose = () => {};
  terminal.syntax.dispose = () => {};
  terminal.lang.dispose = async () => {};
  terminal.terminalState = { dispose() {} };

  terminal.runtimeBackend.closeAndWait = async session => {
    assert.equal(session, handle);
    throw new Error('shutdown failed');
  };
  terminal.runtimeBackend.getReconnectInfo = () => ({ sessionId: handle.sessionId });
  await assert.rejects(terminal.forceClose(), /shutdown failed/);
  assert.equal(terminal.rProcess, handle);
  assert.equal(terminal.attachment.state, 'ready');
  assert.equal(fixture.proxiesByRuntimeSession.get(handle.sessionId), proxy);
  assert.equal(server.listening, true);
  assert.equal(client.socket.destroyed, false);
  assert.equal(fixture.preparations[0].disposed, !restored,
    'closure releases its own prepared script while preserving the accepted proxy');

  const shutdown = deferred();
  terminal.runtimeBackend.closeAndWait = () => shutdown.promise;
  const closing = terminal.forceClose();
  assert.equal(terminal.forceClose(), closing, 'concurrent closes share verification');
  assert.equal(server.listening, true, 'retain the proxy until shutdown is verified');
  shutdown.resolve(); // Explicit shutdown does not invoke the runtime exit callback.
  await closing;
  assert.equal(server.listening, false, 'close the actual listening socket');
  await waitFor(() => client.socket.destroyed);
  assert.equal(proxy.getPipePath(), undefined);
  assert.equal(fixture.proxiesByRuntimeSession.has(handle.sessionId), false);
  assert.equal(fixture.preparationsByRuntimeSession.has(handle.sessionId), false);
  assert.equal(fixture.preparations[0].disposed, true);
  assert.equal(terminal.rProcess, null);
  assert.equal(terminal.attachment.state, 'cancelled');
  await terminal.forceClose();
  assert.equal(server.listening, false, 'subsequent UI cleanup is safe');
});
}

test("Unix sess proxy is placed in a private directory before listening", { skip: process.platform === "win32" }, async (t) => {
  const fs = require("node:fs");
  const { SessProxy } = loadSource("src/Runtime/VSCR/sess/sessProxy.ts");
  const proxy = new SessProxy({ runtimeHostPath, upstreamPipePath: "/nonexistent-upstream" });
  t.after(() => proxy.dispose());
  const socketPath = await proxy.start();
  const directory = path.dirname(socketPath);
  assert.equal(fs.statSync(directory).mode & 0o777, 0o700);
  assert.equal(fs.statSync(socketPath).mode & 0o777, 0o600);
  proxy.dispose();
});

test("sess proxy publishes its endpoint only after permissions succeed", { skip: process.platform === "win32" }, async (t) => {
  const fs = require("node:fs");
  let releasePermissions;
  const permissionGate = new Promise((resolve) => { releasePermissions = resolve; });
  const { SessProxy } = loadSource("src/Runtime/VSCR/sess/sessProxy.ts", {
    fs: { ...fs, promises: { ...fs.promises, chmod: async (...args) => {
      await permissionGate;
      return fs.promises.chmod(...args);
    } } },
  });
  const server = await upstream(t);
  const proxy = new SessProxy({ runtimeHostPath, upstreamPipePath: server.endpoint });
  proxy.setWorkspaceDataListener(undefined, async () => workspace);
  t.after(() => { releasePermissions(); proxy.dispose(); });
  const starting = proxy.start();
  await waitFor(() => proxy.server?.listening);
  assert.equal(proxy.getPipePath(), undefined);
  const premature = await connectR(t, proxy.server.address());
  send(premature.socket, attach);
  await delay(30);
  assert.equal(proxy.isConnected(), false);
  assert.equal(server.sockets.length, 0);
  assert.deepEqual(premature.messages, []);
  releasePermissions();
  const endpoint = await starting;
  await waitFor(() => premature.socket.destroyed);
  const r = await connectR(t, endpoint);
  send(r.socket, attach);
  await waitFor(() => proxy.getWorkspaceData());
  assert.equal(proxy.getSessionId(), attach.params.session_id);
});

test("sess startup uses opaque upstream attachment preparation per proxy", async (t) => {
  for (const plotBackend of ["auto", "standard", "httpgd", "jgd", "native"]) {
    await t.test(plotBackend, async (t) => {
      const fixture = integrationFixture(t, {
        protocolVersion: 2, endpoint: "upstream", plotBackend,
      });
      const integration = fixture.create();
      const env = { SESS_DISCOVERY_FILE: "inherited", SESS_ENDPOINT: "inherited", JGD_SOCKET: "old" };
      await integration.prepareStart(env);
      assert.equal(fixture.preparations.length, 1);
      assert.equal(fixture.preparations[0].endpoint, integration.connection.pipePath);
      assert.equal(fixture.preparations[0].attachmentId, "prep-1");
      assert.equal(env.R_CONSOLE_SESSION_BOOTSTRAP, fixture.preparations[0].scriptPath);
      assert.equal(env.SESS_PLOT_BACKEND, plotBackend);
      assert.equal(env.SESS_RSTUDIOAPI, "FALSE");
      assert.equal(env.SESS_ENDPOINT, undefined);
      assert.equal(env.SESS_DISCOVERY_FILE, undefined);
      assert.equal(env.JGD_SOCKET, undefined);
      assert.equal(fixture.discoveries(), 1);
      assert.deepEqual(fixture.warnings, []);
      fixture.host.rProcess = { sessionId: randomUUID() };
      integration.afterRuntimeStarted();
      assert.equal(fixture.preparations[0].disposed, false);
      integration.handleMainPrompt();
      assert.equal(fixture.preparations[0].disposed, true);
    });
  }
});

for (const recovery of ['none', 'manager Retry', 'manual attachment']) {
test(`Windows startup disconnect retires bootstrap confirmation (${recovery})`, { skip: !windows }, async t => {
  const { SessionAttachment } = loadSource('src/Runtime/sessions/sessionAttachment.ts');
  const server = await upstream(t);
  const fixture = integrationFixture(t, { endpoint: server.endpoint }, { getSessionReference: () => undefined });
  const attachment = fixture.host.attachment = new SessionAttachment(false);
  const integration = fixture.create(), terminal = { name: 'startup recovery' };
  await integration.prepareStart({});
  fixture.host.rProcess = { sessionId: randomUUID() };
  fixture.host.mode = 'executing';
  attachment.runtimeReady = true;
  integration.afterRuntimeStarted();
  integration.setTerminal(terminal);
  await waitFor(() => fixture.terminalIntegrations.has(terminal));
  const initial = await connectR(t, integration.connection.pipePath);
  send(initial.socket, attachV2);
  await waitFor(() => server.messages.some(message => message.method === 'attach'));
  server.sockets[0].destroy();
  await waitFor(() => attachment.state === 'failed');
  assert.equal(fixture.warnings.length, 1);
  assert.match(fixture.warnings[0], /disconnected/);

  t.mock.timers.enable({ apis: ['setTimeout'] });
  fixture.host.mode = 'ready';
  integration.handleMainPrompt();
  t.mock.timers.tick(1000);
  if (recovery === 'none') {
    t.mock.timers.tick(500);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(attachment.state, 'failed');
    assert.match(attachment.failure.message, /disconnected/);
    assert.equal(fixture.warnings.length, 1, 'the first prompt cannot report the failed bootstrap again');
    assert.deepEqual(fixture.commands, []);
    return;
  }

  let manual;
  if (recovery === 'manager Retry') {
    attachment.begin('vscode-r');
    integration.requestAttachment();
  } else {
    manual = fixture.terminalIntegrations.get(terminal).attach({
      isCancellationRequested: false, onCancellationRequested: () => ({ dispose() {} }),
    });
  }
  await waitFor(() => fixture.commands.length === 1);
  t.mock.timers.tick(500); // The abandoned bootstrap's confirmation would expire here.
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(attachment.state, 'pending');
  assert.equal(fixture.host.mode, 'executing');
  t.mock.timers.tick(5000);
  assert.equal(attachment.state, 'pending', 'R execution has no confirmation deadline');
  fixture.host.mode = 'ready';
  integration.handleMainPrompt();
  t.mock.timers.tick(1499);
  assert.equal(attachment.state, 'pending', 'the retry receives its own full confirmation period');
  t.mock.timers.tick(1);
  await waitFor(() => attachment.state === 'failed');
  if (manual) assert.equal(await manual, false);
  assert.match(attachment.failure.message, /after 1 attempt/);
  assert.equal(fixture.commands.length, 1);
  assert.equal(fixture.warnings.length, recovery === 'manager Retry' ? 1 : 2);
});
}

test('a retired bootstrap timeout callback cannot reject a manager Retry', { skip: !windows }, async t => {
  const { SessionAttachment } = loadSource('src/Runtime/sessions/sessionAttachment.ts');
  const server = await upstream(t);
  const fixture = integrationFixture(t, { endpoint: server.endpoint }, { getSessionReference: () => undefined });
  const attachment = fixture.host.attachment = new SessionAttachment(false);
  const integration = fixture.create();
  await integration.prepareStart({});
  fixture.host.rProcess = { sessionId: randomUUID() };
  attachment.runtimeReady = true;
  integration.afterRuntimeStarted();
  const initial = await connectR(t, integration.connection.pipePath);
  send(initial.socket, attachV2);
  await waitFor(() => server.messages.some(message => message.method === 'attach'));
  // Leave upstream acceptance pending while the initial command returns to its prompt.
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const schedule = global.setTimeout;
  let expired;
  t.mock.method(global, 'setTimeout', (callback, ms, ...args) => {
    if (ms === 1500 && !expired) expired = callback;
    return schedule(callback, ms, ...args);
  });
  integration.handleMainPrompt();
  assert.equal(typeof expired, 'function');
  server.sockets[0].destroy();
  await waitFor(() => attachment.state === 'failed');
  attachment.begin('vscode-r');
  integration.requestAttachment();
  await waitFor(() => fixture.commands.length === 1);
  // Exercise the ownership guard independently of clearTimeout cancelling dispatch.
  expired();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(attachment.state, 'pending');
  const client = await connectR(t, integration.connection.pipePath);
  send(client.socket, attachV2);
  await waitFor(() => integration.proxy?.getSessionId());
  fixture.emitConnection({ kind: 'connected', session: {
    sessionId: attachV2.params.session_id, connectionId: 'retry', attachmentId: fixture.preparations[1].attachmentId,
  } });
  assert.equal((await attachment.result).status, 'ready');
  fixture.host.mode = 'ready';
  integration.handleMainPrompt();
  t.mock.timers.tick(10000);
  assert.equal(attachment.state, 'ready');
  assert.equal(fixture.warnings.length, 1);
  assert.equal(fixture.commands.length, 1);
});

for (const prompted of (windows ? [false, true] : [false])) test(`closing a new runtime retires bootstrap confirmation before a late main prompt (already prompted=${prompted})`, async t => {
  const { SessionAttachment } = loadSource('src/Runtime/sessions/sessionAttachment.ts');
  const fixture = integrationFixture(t, { endpoint: 'upstream' });
  const attachment = fixture.host.attachment = new SessionAttachment(false);
  const integration = fixture.create();
  await integration.prepareStart({});
  fixture.host.rProcess = { sessionId: randomUUID() };
  attachment.runtimeReady = true;
  integration.afterRuntimeStarted();
  const proxy = integration.proxy;
  t.mock.timers.enable({ apis: ['setTimeout'] });
  if (prompted) integration.handleMainPrompt();
  attachment.beginClose();
  assert.equal(fixture.preparations[0].disposed, true);
  assert.equal(proxy.getPipePath(), undefined);
  integration.handleMainPrompt();
  assert.equal(integration.attachmentWaiter, undefined, 'shutdown must not start another confirmation timer');
  t.mock.timers.tick(1500);
  assert.equal(attachment.state, 'cancelled');
  assert.deepEqual(fixture.warnings, []);
  assert.deepEqual(fixture.commands, []);
  attachment.endClose(true); // Verified shutdown failed; the runtime remains usable.
  integration.handleMainPrompt(); integration.handleInputChanged(); integration.setActive(true);
  assert.equal(attachment.state, 'failed');
  assert.equal(integration.attachmentWaiter, undefined);
  assert.deepEqual(fixture.commands, []);
  attachment.begin('vscode-r'); integration.requestAttachment();
  await waitFor(() => fixture.commands.length === 1);
  assert.equal(fixture.preparations.length, 2, 'explicit Retry starts fresh attachment work');
});

test('permanent closure prevents delayed reattachment preparation from submitting a hidden command', async t => {
  const { createTerminal } = require('../helpers/submission-terminal.cjs');
  const { SessionAttachment } = loadSource('src/Runtime/sessions/sessionAttachment.ts');
  const preparation = Promise.withResolvers(), started = Promise.withResolvers(), shutdown = Promise.withResolvers();
  const fixture = integrationFixture(t, { endpoint: 'upstream' }, {
    prepareAttachment: () => { started.resolve(); return preparation.promise; },
  });
  const { terminal, commands } = createTerminal();
  terminal.extensionPath = path.resolve(__dirname, '../..');
  terminal.rProcess = { sessionId: randomUUID() };
  terminal.attachment = new SessionAttachment(true);
  terminal.attachment.runtimeReady = true;
  const integration = fixture.create(terminal.runtimeHostAdapter);
  integration.handleRuntimeState(); integration.handleMainPrompt();
  await started.promise;
  terminal.runtimeBackend.getReconnectInfo = () => ({ sessionId: terminal.rProcess.sessionId });
  terminal.runtimeBackend.closeAndWait = () => shutdown.promise;
  const closing = assert.rejects(terminal.forceClose(), /shutdown failed/);
  assert.equal(terminal.attachment.closing, true);
  let disposed = false;
  preparation.resolve({ attachmentId: 'delayed', command: 'source("late.R")', dispose() { disposed = true; } });
  await waitFor(() => !integration.reconnectOperation);
  integration.handleMainPrompt();
  assert.equal(disposed, true);
  assert.deepEqual(commands, []);
  assert.equal(integration.attachmentWaiter, undefined);
  shutdown.reject(Error('shutdown failed')); await closing;
  assert.equal(terminal.attachment.closing, false);
  assert.equal(terminal.attachment.state, 'failed');
  integration.handleMainPrompt(); integration.handleInputChanged(); integration.setActive(true);
  assert.deepEqual(commands, []);
  assert.deepEqual(fixture.warnings, []);
});

test('closing the view during initial attachment preparation releases the proxy and late script', async t => {
  const { terminal } = require('../helpers/submission-terminal.cjs').createTerminal();
  const { SessionAttachment } = loadSource('src/Runtime/sessions/sessionAttachment.ts');
  terminal.extensionPath = path.resolve(__dirname, '../..');
  terminal.rProcess = null;
  terminal.mode = 'starting';
  terminal.attachment = new SessionAttachment();
  terminal.rHistory.dispose = terminal.syntax.dispose = () => {};
  terminal.lang.dispose = async () => {};
  const started = Promise.withResolvers(), pending = Promise.withResolvers();
  const f = integrationFixture(t, { endpoint: 'upstream' }, {
    prepareAttachment: () => { started.resolve(); return pending.promise; },
  });
  const integration = f.create(terminal.runtimeHostAdapter);
  const runtime = loadSource('src/Terminal/rTerminal/runtime.ts', {
    vscode: {}, '../../Runtime/VSCR': { getVscodeRIntegration: () => integration },
  });
  const { RTerminal } = loadSource('src/Terminal/rTerminal.ts', {
    vscode: { EventEmitter: class {} }, './rTerminal/lang': {}, './rTerminal/runtime': runtime,
  });
  Object.setPrototypeOf(terminal, RTerminal.prototype);
  const prepared = integration.prepareStart({});
  await started.promise;
  const proxy = integration.proxy;
  await terminal.releaseExtensionResources();
  assert.equal(proxy.getPipePath(), undefined);
  let disposed = false;
  pending.resolve({ dispose() { disposed = true; } });
  await prepared;
  assert.equal(disposed, true);
  assert.deepEqual(f.warnings, []);
});

test("missing plot backend preference falls back to auto in the R launch environment", async (t) => {
  const fixture = integrationFixture(t, { endpoint: "upstream" });
  const integration = fixture.create();
  const env = { SESS_PLOT_BACKEND: "inherited" };
  await integration.prepareStart(env);
  assert.equal(env.SESS_PLOT_BACKEND, "auto");
  assert.equal(fixture.preparations.length, 1);
});

test("sess launch follows the current RStudio API emulation setting", async (t) => {
  for (const enabled of [false, true]) {
    await t.test(String(enabled), async (t) => {
      const fixture = integrationFixture(t, { endpoint: "upstream" });
      fixture.settings.emulateRStudioAPI = enabled;
      const env = {};
      await fixture.create().prepareStart(env);
      assert.equal(env.SESS_RSTUDIOAPI, enabled ? "TRUE" : "FALSE");
    });
  }
});

test("sess launch safely declines missing or unsupported upstream APIs", async (t) => {
  for (const info of [undefined, { protocolVersion: 2, endpoint: "" }]) {
    const fixture = integrationFixture(t, info);
    const env = { SESS_ENDPOINT: "inherited", SESS_DISCOVERY_FILE: "inherited", R_CONSOLE_SESSION_BOOTSTRAP: "old" };
    await fixture.create().prepareStart(env);
    assert.deepEqual(env, {});
    assert.equal(fixture.warnings.length, 1);
  }
  for (const api of [{}, { session: { getConnectionInfo: async () => ({ endpoint: "upstream" }), activate: async () => false } }]) {
    const fixture = integrationFixture(t);
    fixture.extension.isActive = true;
    fixture.extension.exports = api;
    const env = {};
    await fixture.create().prepareStart(env);
    assert.deepEqual(env, {});
    assert.equal(fixture.warnings.length, 1);
  }
});

test("focus before attach activates the stable identity and a detached UI reuses its live proxy", { timeout: 10000 }, async (t) => {
  const server = await upstream(t);
  const fixture = integrationFixture(t, { protocolVersion: 1, endpoint: server.endpoint, plotBackend: "standard" });
  const integration = fixture.create();
  const env = {};
  await integration.prepareStart(env);
  fixture.host.rProcess = { sessionId: randomUUID() };
  integration.afterRuntimeStarted();
  const firstTerminal = { name: "R Console first" };
  const activeTerminal = { name: "R Console active" };
  integration.setActive(true, firstTerminal);
  integration.setActive(false);
  integration.setActive(true, activeTerminal);
  integration.handleMainPrompt();
  assert.deepEqual(fixture.activations, []);
  const r = await connectR(t, integration.connection.pipePath);
  send(r.socket, attach);
  await waitFor(() => fixture.activations.length === 1 && server.messages.length > 0);
  assert.deepEqual(fixture.activations, [attach.params.session_id]);
  assert.deepEqual(fixture.activationOptions, [{
    terminal: activeTerminal, connectionId: "conn-stable-r-session", select: true,
  }]);
  assert.deepEqual(server.messages[0], attach);
  await waitFor(() => integration.getCachedWorkspaceData() !== undefined);
  assert.deepEqual(integration.getCachedWorkspaceData(), workspace);
  integration.disposeUi();
  const restored = fixture.create();
  restored.attachRuntime();
  const reattachedTerminal = { name: "R Console restored" };
  restored.setActive(true, reattachedTerminal);
  restored.handleMainPrompt();
  await waitFor(() => fixture.activations.length >= 2);
  assert.ok(fixture.activations.every((id) => id === attach.params.session_id));
  assert.deepEqual(fixture.activationOptions, [
    { terminal: activeTerminal, connectionId: "conn-stable-r-session", select: true },
    { terminal: reattachedTerminal, connectionId: "conn-stable-r-session", select: true },
  ]);
  assert.ok(fixture.discoveries() >= 1);
  assert.deepEqual(fixture.commands, []);
});

for (const busy of [false, true]) {
test(`reused proxy refreshes completion on the first live main prompt (busy on return: ${busy})`, async t => {
  const { SessionAttachment } = loadSource("src/Runtime/sessions/sessionAttachment.ts");
  const server = await upstream(t);
  const fixture = integrationFixture(t, { endpoint: server.endpoint });
  const reads = [];
  let globalenv = { priorWorkspaceToken: { type: "integer" } };
  fixture.host.runtimeBackend.inspectMemberNames = async (session, query) => {
    reads.push({ session, query });
    return { status: "workspace", data: { search: ["package:base"], globalenv } };
  };
  const original = fixture.create();
  await original.prepareStart({});
  const sessionId = randomUUID();
  fixture.host.rProcess = { sessionId };
  original.afterRuntimeStarted();
  const r = await connectR(t, original.connection.pipePath);
  send(r.socket, attach);
  await waitFor(() => original.getCachedWorkspaceData()?.revision === 1);
  original.disposeUi();

  globalenv = { freshWorkspaceToken: { type: "integer" } };
  const update = { jsonrpc: "2.0", method: "workspace_updated" };
  send(r.socket, update);
  await waitFor(() => server.messages.length === 2);
  assert.equal(reads.length, 1, "the detached UI no longer owns a reader");

  const host = { ...fixture.host, rProcess: { sessionId }, attachment: new SessionAttachment(true) };
  const restored = fixture.create(host);
  restored.attachRuntime();
  // Include a manager restore without focus. On Unix the main prompt can
  // then arrive before the integration has rebound the existing proxy.
  if (busy) restored.setActive(true, { name: "Restored R Console" });
  restored.handleMainPrompt(); // A buffered prompt precedes the authenticated session state.
  restored.handleHostConnected();
  assert.equal(reads.length, 1);
  host.attachment.runtimeReady = true;
  restored.handleRuntimeState();
  if (busy) {
    host.mode = "executing";
    host.promptReady = false;
    await waitFor(() => restored.getCachedWorkspaceData() !== undefined);
    assert.equal(reads.length, 1, "a busy reattachment must wait for the live main prompt");
    host.mode = "ready";
    host.promptReady = true;
  }
  restored.handleMainPrompt();
  await waitFor(() => restored.getCachedWorkspaceData()?.revision === 2);
  assert.deepEqual(restored.getCachedWorkspaceData().globalenv, globalenv);
  restored.handleMainPrompt();
  assert.equal(reads.length, 2, "ordinary prompts do not poll the workspace");
  assert.equal(reads[1].session, host.rProcess);
  assert.deepEqual(reads[1].query, { root: ".GlobalEnv", target: "workspace", steps: [] });
  assert.deepEqual(fixture.commands, []);
  assert.deepEqual(r.messages, []);
  assert.deepEqual(server.messages, [attach, update]);
});
}

test("restored runtime uses new preparation and waits for confirmed attach", async (t) => {
  const fixture = integrationFixture(t, {
    protocolVersion: 2, endpoint: "upstream", plotBackend: "jgd",
  });
  fixture.host.rProcess = { sessionId: randomUUID() };
  fixture.host.inputState.text = "unfinished";
  const integration = fixture.create();
  integration.setActive(true, { name: "R Console" });
  if (windows) integration.handleRuntimeState();
  integration.handleMainPrompt();
  await delay(20);
  assert.deepEqual(fixture.commands, []);
  fixture.host.inputState.text = "";
  await waitFor(() => integration.connection?.pipePath);
  const waitingEndpoint = integration.connection.pipePath;
  integration.handleMainPrompt();
  integration.handleMainPrompt();
  await waitFor(() => fixture.commands.length === 1);
  assert.equal(integration.connection.pipePath, waitingEndpoint);
  assert.equal(fixture.commands[0].code,
    `Sys.setenv(SESS_PLOT_BACKEND = "jgd", SESS_RSTUDIOAPI = "FALSE"); ${fixture.preparations[0].command}`);
  assert.equal(fixture.preparations[0].endpoint, integration.connection.pipePath);
  assert.equal(integration.reconnectPending, true);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  fixture.host.mode = "ready";
  integration.handleMainPrompt();
  assert.equal(fixture.preparations[0].disposed, true);
  assert.equal(integration.reconnectPending, true);
  assert.equal(integration.reconnectRetryBlocked, false);
  assert.equal(fixture.commands.length, 1);
  fixture.settings.emulateRStudioAPI = true;
  t.mock.timers.tick(1499);
  assert.equal(fixture.commands.length, 1);
  t.mock.timers.tick(1);
  if (windows) {
    await waitFor(() => integration.reconnectRetryBlocked);
    assert.equal(integration.proxy, undefined);
    integration.requestAttachment();
  }
  await waitFor(() => fixture.commands.length === 2);
  assert.equal(fixture.commands[1].code,
    `Sys.setenv(SESS_PLOT_BACKEND = "jgd", SESS_RSTUDIOAPI = "TRUE"); ${fixture.preparations[1].command}`);
  assert.equal(fixture.preparations.length, 2);
});

test("restored runtime rebinds its terminal after sess reconnect", { timeout: 10000 }, async (t) => {
  const server = await upstream(t);
  const fixture = integrationFixture(t, {
    protocolVersion: 2,
    endpoint: server.endpoint,
    plotBackend: "standard",
  });
  fixture.host.rProcess = { sessionId: randomUUID() };
  const integration = fixture.create();
  const terminal = { name: "R Console restored" };

  integration.setActive(true, terminal);
  integration.handleMainPrompt();
  await waitFor(() => fixture.commands.length === 1 && integration.connection?.pipePath);

  const r = await connectR(t, integration.connection.pipePath);
  send(r.socket, attachV2);
  await waitFor(() => fixture.activations.length === 1);

  assert.deepEqual(fixture.activations, [attachV2.params.session_id]);
  assert.deepEqual(fixture.activationOptions, [{
    terminal, connectionId: "conn-protocol-2-session", select: true,
  }]);
});

test("activation rejected before upstream attach completes retries on workspace data", { timeout: 10000 }, async (t) => {
  const server = await upstream(t);
  const activations = [];
  const fixture = integrationFixture(t, { protocolVersion: 1, endpoint: server.endpoint, plotBackend: "standard" }, {
    activate: async (id) => { activations.push(id); return activations.length > 1; },
  });
  let resolveWorkspace;
  fixture.host.runtimeBackend.inspectMemberNames = () => new Promise(resolve => { resolveWorkspace = resolve; });
  const integration = fixture.create();
  const env = {};
  await integration.prepareStart(env);
  fixture.host.rProcess = { sessionId: randomUUID() };
  integration.afterRuntimeStarted();
  integration.setActive(true, { name: "R Console focused" });
  const r = await connectR(t, integration.connection.pipePath);
  send(r.socket, attach);
  await waitFor(() => activations.length === 1 && resolveWorkspace);
  resolveWorkspace({ status: "workspace", data: workspace });
  await waitFor(() => activations.length === 2);
  assert.deepEqual(activations, [attach.params.session_id, attach.params.session_id]);
  assert.deepEqual(fixture.commands, []);
  integration.setActive(false);
  send(r.socket, { jsonrpc: "2.0", method: "workspace_updated", params: {} });
  await delay(20);
  assert.equal(activations.length, 2);
});

test("runtime exit cancels pending connection discovery", async (t) => {
  let resolve;
  const fixture = integrationFixture(t, undefined, { getConnectionInfo: () => new Promise((done) => { resolve = done; }) });
  fixture.host.rProcess = { sessionId: randomUUID() };
  const integration = fixture.create();
  integration.setActive(true);
  if (windows) integration.handleRuntimeState();
  await waitFor(() => resolve);
  integration.handleRuntimeExit();
  resolve({ protocolVersion: 1, endpoint: "upstream", plotBackend: "standard" });
  await delay(20);
  assert.equal(integration.proxy, undefined);
  assert.equal(integration.connection, undefined);
  assert.deepEqual(fixture.commands, []);
});

test("disconnect invalidates cached connection and reconnects through a new proxy", { timeout: 10000 }, async (t) => {
  const server = await upstream(t);
  const fixture = integrationFixture(t, { protocolVersion: 2, endpoint: server.endpoint });
  const integration = fixture.create();
  const env = {};
  await integration.prepareStart(env);
  fixture.host.rProcess = { sessionId: randomUUID() };
  integration.afterRuntimeStarted();
  integration.setActive(true, { name: "R Console" });
  const r = await connectR(t, integration.connection.pipePath);
  send(r.socket, attachV2);
  await waitFor(() => fixture.activations.length === 1);
  integration.handleMainPrompt();
  const original = integration.connection.pipePath;
  r.socket.destroy();
  if (windows) {
    await waitFor(() => integration.reconnectRetryBlocked);
    integration.setActive(false); integration.setActive(true); integration.handleMainPrompt();
    assert.equal(fixture.commands.length, 0);
    integration.requestAttachment();
  }
  await waitFor(() => integration.reconnectPending);
  integration.handleMainPrompt();
  await waitFor(() => fixture.commands.length === 1);
  assert.notEqual(integration.connection.pipePath, original);
  assert.equal(fixture.preparations[1].endpoint, integration.connection.pipePath);
  assert.equal(integration.reconnectPending, true);
  const newR = await connectR(t, integration.connection.pipePath);
  send(newR.socket, attachV2);
  await waitFor(() => fixture.activations.length >= 2);
  assert.equal(integration.reconnectPending, false);
});

test("a lost or replaced sess connection retires the terminal's old signatures while R stays live", async t => {
  const { RTermLang } = loadSource("src/Terminal/rTerminal/lang.ts", {
    vscode: {}, "../../Language/completion": {},
    "../../Language/consoleLspClient": { ConsoleLspClient: class {} },
    "../../Language/consoleLspClient/virtualRDocument": { VirtualRDocument: class {} },
  });
  const lang = new RTermLang({ extensionPath: "", rPath: "R", env: {} });
  const server = await upstream(t);
  const fixture = integrationFixture(t, { endpoint: server.endpoint });
  fixture.host.onSessionDataChanged = data => lang.updateSessionData(data);
  let str = "function(oldArg)";
  fixture.host.runtimeBackend.inspectMemberNames = async () => ({
    status: "workspace", data: { search: ["package:stats"], globalenv: { f: { type: "closure", str } } },
  });
  const integration = fixture.create();
  await integration.prepareStart({});
  fixture.host.rProcess = { sessionId: randomUUID() };
  integration.afterRuntimeStarted();
  const endpoint = integration.connection.pipePath;
  const first = await connectR(t, endpoint);
  send(first.socket, attach);
  await waitFor(() => lang.cachedSessionData?.globalenv.f.str === str);
  fixture.host.mode = "executing";
  fixture.host.promptReady = false;
  const second = await connectR(t, endpoint);
  send(second.socket, { ...attach, params: { ...attach.params, session_id: "replacement" } });
  await waitFor(() => integration.proxy?.getSessionId() === "replacement");
  assert.equal(lang.cachedSessionData, undefined, "a replacement can start while R is busy");
  str = "function(newArg)";
  fixture.host.mode = "ready";
  fixture.host.promptReady = true;
  integration.handleMainPrompt();
  await waitFor(() => lang.cachedSessionData?.globalenv.f.str === str);
  second.socket.destroy();
  await waitFor(() => !integration.getCachedWorkspaceData());
  assert.equal(lang.cachedSessionData, undefined, "the terminal must also discard the proxy's snapshot");
  assert.deepEqual(lang.sessionState.attachedPackages, ["stats"]);
});

test("cached proxy connection is not reused after transport loss before disconnect callback", { timeout: 10000 }, async (t) => {
  const server = await upstream(t);
  const fixture = integrationFixture(t, { protocolVersion: 2, endpoint: server.endpoint });
  const integration = fixture.create();
  await integration.prepareStart({});
  const firstProxy = integration.proxy;
  const firstEndpoint = integration.connection.pipePath;
  const r = await connectR(t, firstEndpoint);
  send(r.socket, attachV2);
  await waitFor(() => integration.proxyWasAttached);
  // Simulate a lost transport before the socket's close listener is delivered.
  firstProxy.isConnected = () => false;
  await integration.resolveCurrentConnection();
  assert.notEqual(integration.connection.pipePath, firstEndpoint);
  assert.notEqual(integration.proxy, firstProxy);
});

test("runtime exit releases unused prepared attachment", async (t) => {
  const fixture = integrationFixture(t, { endpoint: "upstream" });
  const integration = fixture.create();
  await integration.prepareStart({});
  assert.equal(fixture.preparations[0].disposed, false);
  integration.handleRuntimeExit();
  assert.equal(fixture.preparations[0].disposed, true);
});

test("background consoles bind without selecting and terminal registrations are disposed on UI detach", { timeout: 10000 }, async (t) => {
  const server = await upstream(t);
  const fixture = integrationFixture(t, { protocolVersion: 2, endpoint: server.endpoint });
  const integration = fixture.create();
  await integration.prepareStart({});
  fixture.host.rProcess = { sessionId: randomUUID() };
  integration.afterRuntimeStarted();
  const terminal = { name: "R Console background" };
  integration.setTerminal(terminal);
  await waitFor(() => fixture.terminalIntegrations.has(terminal));
  const r = await connectR(t, integration.connection.pipePath);
  send(r.socket, attachV2);
  await waitFor(() => fixture.activations.length === 1 && !integration.reconnectPending);
  assert.deepEqual(fixture.activationOptions[0], {
    terminal, connectionId: "conn-protocol-2-session", select: false,
  });
  integration.setActive(true, terminal);
  await waitFor(() => fixture.activations.length === 2);
  assert.equal(fixture.activationOptions[1].select, true);
  integration.disposeUi();
  assert.equal(fixture.terminalIntegrations.has(terminal), false);
});

test("manual attach delegates through the same sess proxy and explicitly binds before success", { timeout: 10000 }, async (t) => {
  const server = await upstream(t);
  const fixture = integrationFixture(t, { protocolVersion: 2, endpoint: server.endpoint });
  const integration = fixture.create();
  await integration.prepareStart({});
  fixture.host.rProcess = { sessionId: randomUUID() };
  integration.afterRuntimeStarted();
  const terminal = { name: "R Console recovery" };
  integration.setTerminal(terminal);
  await waitFor(() => fixture.terminalIntegrations.has(terminal));
  const hook = fixture.terminalIntegrations.get(terminal);
  integration.handleMainPrompt();
  const pending = hook.attach({ isCancellationRequested: false, onCancellationRequested: () => ({ dispose() {} }) });
  await waitFor(() => fixture.commands.length === 1);
  assert.equal(fixture.commands[0].code,
    `Sys.setenv(SESS_PLOT_BACKEND = "auto", SESS_RSTUDIOAPI = "FALSE"); ${fixture.preparations[1].command}`);
  assert.equal(fixture.preparations[1].endpoint, integration.connection.pipePath);
  const r = await connectR(t, integration.connection.pipePath);
  send(r.socket, attachV2);
  assert.equal(await pending, true);
  assert.deepEqual(fixture.activationOptions.at(-1), {
    terminal, connectionId: "conn-protocol-2-session", select: false,
  });
});

test("replaced attachment references do not bind stale sessions", { timeout: 10000 }, async (t) => {
  const server = await upstream(t);
  let reference;
  const fixture = integrationFixture(t, { protocolVersion: 2, endpoint: server.endpoint }, {
    getSessionReference: () => reference,
  });
  const integration = fixture.create();
  await integration.prepareStart({});
  const terminal = { name: "R Console" };
  integration.setActive(true, terminal);
  await waitFor(() => fixture.terminalIntegrations.has(terminal));
  const r = await connectR(t, integration.connection.pipePath);
  send(r.socket, attachV2);
  await waitFor(() => integration.proxy?.getSessionId());
  const sessionId = attachV2.params.session_id;
  fixture.emitConnection({ kind: "connected", session: {
    sessionId, connectionId: "stale", attachmentId: "not-ours",
  } });
  await delay(20);
  assert.deepEqual(fixture.activations, []);
  reference = { sessionId, connectionId: "current", attachmentId: fixture.preparations[0].attachmentId };
  fixture.emitConnection({ kind: "connected", session: reference });
  await waitFor(() => fixture.activations.length === 1);
  assert.equal(fixture.activationOptions[0].connectionId, "current");
});

test("two concurrent consoles retain independent proxy bindings and switch only on focus", { timeout: 10000 }, async (t) => {
  const server = await upstream(t);
  const references = new Map();
  const fixture = integrationFixture(t, { protocolVersion: 2, endpoint: server.endpoint }, {
    getSessionReference: (sessionId) => references.get(sessionId),
  });
  const firstHost = fixture.host;
  const secondHost = { ...firstHost };
  const first = fixture.create(firstHost);
  const second = fixture.create(secondHost);
  await first.prepareStart({});
  await second.prepareStart({});
  firstHost.rProcess = { sessionId: randomUUID() };
  secondHost.rProcess = { sessionId: randomUUID() };
  first.afterRuntimeStarted();
  second.afterRuntimeStarted();
  const firstTerminal = { name: "R Console A" };
  const secondTerminal = { name: "R Console B" };
  first.setTerminal(firstTerminal);
  second.setTerminal(secondTerminal);
  await waitFor(() => fixture.terminalIntegrations.size === 2);
  const firstSocket = await connectR(t, first.connection.pipePath);
  const secondSocket = await connectR(t, second.connection.pipePath);
  const firstId = "console-a";
  const secondId = "console-b";
  references.set(firstId, { sessionId: firstId, connectionId: "a1", attachmentId: fixture.preparations[0].attachmentId });
  references.set(secondId, { sessionId: secondId, connectionId: "b1", attachmentId: fixture.preparations[1].attachmentId });
  send(firstSocket.socket, { ...attachV2, params: { ...attachV2.params, session_id: firstId } });
  send(secondSocket.socket, { ...attachV2, params: { ...attachV2.params, session_id: secondId } });
  await waitFor(() => fixture.activations.length === 2 && !first.reconnectPending && !second.reconnectPending);
  const bindings = new Map(fixture.activationOptions.slice(0, 2).map((options) => [options.terminal, options]));
  assert.deepEqual(bindings.get(firstTerminal), { terminal: firstTerminal, connectionId: "a1", select: false });
  assert.deepEqual(bindings.get(secondTerminal), { terminal: secondTerminal, connectionId: "b1", select: false });
  first.setActive(true, firstTerminal);
  await waitFor(() => fixture.activations.length === 3);
  assert.equal(fixture.activations[2], firstId);
  assert.equal(fixture.activationOptions[2].select, true);
  first.setActive(false);
  second.setActive(true, secondTerminal);
  await waitFor(() => fixture.activations.length === 4);
  assert.equal(fixture.activations[3], secondId);
  assert.equal(fixture.activationOptions[3].select, true);
});

for (const late of ['resolve', 'reject']) for (const returnBeforeCompletion of [false, true]) {
test(`console switching resumes attachment (${late}, return before old preparation=${returnBeforeCompletion})`, { timeout: 10000 }, async (t) => {
  const { SessionAttachment } = loadSource('src/Runtime/sessions/sessionAttachment.ts');
  const server = await upstream(t);
  let settlePreparation;
  const fixture = integrationFixture(t, { endpoint: server.endpoint }, {
    prepareAttachment: ({ connection }) => {
      const index = fixture.preparations.length + 1;
      const preparation = { attachmentId: `prep-${index}`, command: `source("/prepared/${index}.R")`,
        endpoint: connection.endpoint, disposed: false, dispose() { this.disposed = true; } };
      fixture.preparations.push(preparation);
      if (index > 1) return Promise.resolve(preparation);
      return new Promise((resolve, reject) => {
        settlePreparation = () => late === 'resolve' ? resolve(preparation) : reject(new Error('Old preparation failed'));
      });
    },
  });
  fixture.host.rProcess = { sessionId: randomUUID() };
  const attachment = fixture.host.attachment = new SessionAttachment();
  attachment.runtimeReady = true;
  attachment.fail('vscode-r', 'Previous attachment failed.');
  const integration = fixture.create();
  const terminal = { name: "R Console recovery" };
  integration.setTerminal(terminal);
  integration.handleMainPrompt();
  await waitFor(() => fixture.terminalIntegrations.has(terminal));
  let cancelled = false;
  let onCancel;
  const token = {
    get isCancellationRequested() { return cancelled; },
    onCancellationRequested: (fn) => { onCancel = fn; return { dispose() {} }; },
  };
  const pending = fixture.terminalIntegrations.get(terminal).attach(token);
  integration.setActive(true, terminal);
  await waitFor(() => settlePreparation);
  assert.equal(attachment.state, 'pending');
  const attachmentResult = attachment.result;
  integration.setActive(false);
  cancelled = true;
  onCancel();
  assert.equal(await pending, false);
  assert.equal(attachment.state, 'pending');
  assert.equal(attachment.failure, undefined);
  assert.equal(attachment.runtimeReady, true);
  if (!returnBeforeCompletion) {
    settlePreparation();
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(fixture.commands, [], 'old preparation cannot submit after switching away');
  }
  integration.setActive(true, terminal);
  await waitFor(() => fixture.commands.length === 1);
  if (returnBeforeCompletion) {
    settlePreparation();
    await new Promise(resolve => setImmediate(resolve));
  }
  if (late === 'resolve') assert.equal(fixture.preparations[0].disposed, true);
  assert.equal(fixture.commands[0].code.endsWith(fixture.preparations[1].command), true);
  assert.equal(attachment.result, attachmentResult, 'switching preserves the console attachment outcome');
  assert.equal(attachment.state, 'pending');
  assert.deepEqual(fixture.warnings, []);
  const client = await connectR(t, integration.connection.pipePath);
  send(client.socket, attachV2);
  assert.equal((await attachmentResult).status, 'ready');
});
}

for (const timing of ['return while R runs', 'prompt before return', 'waiting for confirmation']) {
  test(`switching between consoles resumes attachment after submission (${timing})`, { timeout: 10000 }, async t => {
    const returnWhileRunning = timing === 'return while R runs';
    const { SessionAttachment } = loadSource('src/Runtime/sessions/sessionAttachment.ts');
    const server = await upstream(t);
    const fixture = integrationFixture(t, { endpoint: server.endpoint });
    fixture.host.rProcess = { sessionId: randomUUID() };
    const attachment = fixture.host.attachment = new SessionAttachment(true);
    attachment.runtimeReady = true;
    const integration = fixture.create(), terminal = { name: 'cancelled attachment' };
    integration.setTerminal(terminal);
    integration.handleRuntimeState(); integration.handleMainPrompt();
    await waitFor(() => fixture.commands.length === 1 && fixture.terminalIntegrations.has(terminal));
    t.mock.timers.enable({ apis: ['setTimeout'] });
    for (let attempt = 1; attempt <= (windows ? 1 : 3); attempt++) {
      await waitFor(() => fixture.commands.length === attempt);
      fixture.host.mode = 'ready'; integration.handleMainPrompt();
      t.mock.timers.tick(1500);
    }
    await waitFor(() => attachment.state === 'failed' && !integration.reconnectOperation);
    const beforeManual = fixture.commands.length;
    let onCancel;
    const hook = fixture.terminalIntegrations.get(terminal);
    const pending = hook.attach({ isCancellationRequested: false,
      onCancellationRequested: fn => { onCancel = fn; return { dispose() {} }; } });
    integration.setActive(true, terminal);
    await waitFor(() => fixture.commands.length === beforeManual + 1);
    const result = attachment.result;
    assert.equal(attachment.state, 'pending');
    if (timing === 'waiting for confirmation') { fixture.host.mode = 'ready'; integration.handleMainPrompt(); }
    integration.setActive(false);
    onCancel();
    assert.equal(await pending, false);
    assert.equal(attachment.state, 'pending');
    assert.equal(attachment.failure, undefined);
    assert.equal(attachment.runtimeReady, true);
    if (timing === 'prompt before return') { fixture.host.mode = 'ready'; integration.handleMainPrompt(); }
    t.mock.timers.tick(10000);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(fixture.commands.length, beforeManual + 1, 'inactive console waits for focus');
    assert.deepEqual(fixture.warnings, []);
    const other = integrationFixture(t, { endpoint: server.endpoint });
    other.host.rProcess = { sessionId: randomUUID() };
    const second = other.create(), secondTerminal = { name: 'second console' };
    second.setTerminal(secondTerminal); second.handleMainPrompt(); second.setActive(true, secondTerminal);
    await waitFor(() => other.commands.length === 1);
    const secondClient = await connectR(t, second.connection.pipePath);
    send(secondClient.socket, { ...attachV2, params: { ...attachV2.params, session_id: 'second-console' } });
    await waitFor(() => other.activations.length === 1);
    second.setActive(false);
    integration.setActive(true, terminal);
    if (returnWhileRunning) {
      assert.equal(fixture.commands.length, beforeManual + 1, 'returning focus cannot interrupt a running R command');
      fixture.host.mode = 'ready'; integration.handleMainPrompt();
    }
    await waitFor(() => fixture.commands.length === beforeManual + 2);
    const client = await connectR(t, integration.connection.pipePath);
    send(client.socket, attachV2);
    assert.equal((await result).status, 'ready');
    assert.equal(attachment.result, result);
    assert.equal(other.commands.length, 1, 'the other console keeps its attachment');
    assert.equal(fixture.activationOptions.at(-1).select, true);
  });
}

test("proxy forwards workspace RPC unchanged and refreshes console completion independently", { timeout: 10000 }, async t => {
  const server = await upstream(t);
  const { SessProxy } = loadSource("src/Runtime/VSCR/sess/sessProxy.ts");
  const proxy = new SessProxy({ runtimeHostPath, upstreamPipePath: server.endpoint });
  t.after(() => proxy.dispose());
  let reads = 0;
  let snapshot = workspace;
  proxy.setWorkspaceDataListener(undefined, async () => { reads++; return snapshot; });
  const r = await connectR(t, await proxy.start());
  send(r.socket, attachV2);
  await waitFor(() => proxy.getWorkspaceData() && server.messages.length);
  assert.equal(proxy.getSessionId(), attachV2.params.session_id);
  assert.deepEqual(server.messages, [attachV2]);
  assert.deepEqual(proxy.getWorkspaceData(), workspace);
  assert.deepEqual(r.messages, []);

  const request = { jsonrpc: "2.0", id: 0, method: "workspace", params: { revision: 1, extra: true } };
  send(server.sockets[0], request);
  await waitFor(() => r.messages.length);
  assert.deepEqual(r.messages, [request]);
  assert.deepEqual(server.messages, [attachV2]);
  const reply = { jsonrpc: "2.0", id: 0, result: { revision: 7, globalenv: { remote: {} } } };
  send(r.socket, reply);
  await waitFor(() => server.messages.length === 2);
  assert.deepEqual(server.messages[1], reply);
  assert.equal(reads, 1);
  assert.deepEqual(proxy.getWorkspaceData(), workspace);

  const update = { jsonrpc: "2.0", method: "workspace_updated" };
  snapshot = { ...workspace, globalenv: { local: {} } };
  send(r.socket, update);
  await waitFor(() => server.messages.length === 3 && proxy.getWorkspaceData()?.revision === 2);
  send(r.socket, update);
  await waitFor(() => server.messages.length === 4);
  assert.deepEqual(server.messages.slice(2), [update, update]);
  assert.equal(reads, 3);
  assert.deepEqual(proxy.getWorkspaceData(), { ...snapshot, revision: 2 });
  assert.deepEqual(r.messages, [request]);
});

test("proxy replacement survives old socket close, forwards Unicode, and propagates upstream disconnect", { timeout: 10000 }, async (t) => {
  const server = await upstream(t);
  const { SessProxy } = loadSource("src/Runtime/VSCR/sess/sessProxy.ts");
  const proxy = new SessProxy({ runtimeHostPath, upstreamPipePath: server.endpoint });
  proxy.setWorkspaceDataListener(undefined, async () => workspace);
  t.after(() => proxy.dispose());
  const endpoint = await proxy.start();
  const first = await connectR(t, endpoint);
  send(first.socket, attach);
  await waitFor(() => proxy.getSessionId() && server.sockets.length === 1);
  const oldSocket = proxy.rSocket;
  const oldUpstream = proxy.upstreamSocket;
  let complete;
  const oldRead = new Promise(resolve => { complete = resolve; });
  proxy.setWorkspaceDataListener(undefined, () => proxy.rSocket === oldSocket ? oldRead : Promise.resolve(workspace));
  const pending = proxy.requestWorkspace();
  const second = await connectR(t, endpoint);
  const replacement = { ...attach, params: { ...attach.params, session_id: "replacement" } };
  send(second.socket, replacement);
  await waitFor(() => server.sockets.length === 2);
  complete({ ...workspace, globalenv: { stale: {} } });
  assert.equal(await pending, undefined);
  assert.deepEqual(proxy.getWorkspaceData().globalenv, {});
  assert.equal(proxy.getSessionId(), "replacement");
  oldSocket.emit("close");
  oldSocket.emit("drain");
  oldUpstream.emit("drain");
  assert.equal(proxy.isConnected(), true);
  await waitFor(() => proxy.getSessionId() === "replacement" && proxy.getWorkspaceData());
  const unicode = { jsonrpc: "2.0", method: "help", params: { text: "café 😀" } };
  const bytes = Buffer.from(`${JSON.stringify(unicode)}\n`);
  const split = bytes.indexOf(Buffer.from("😀")) + 1;
  second.socket.write(bytes.subarray(0, split));
  await delay(10);
  second.socket.write(bytes.subarray(split));
  await waitFor(() => server.messages.some((message) => message.method === "help"));
  assert.deepEqual(server.messages.find((message) => message.method === "help"), unicode);
  server.sockets[1].write(bytes.subarray(0, split));
  await delay(10);
  server.sockets[1].write(bytes.subarray(split));
  await waitFor(() => second.messages.some((message) => message.method === "help"));
  assert.deepEqual(second.messages.find((message) => message.method === "help"), unicode);
  server.sockets[1].destroy();
  await waitFor(() => second.socket.destroyed);
  assert.equal(proxy.isConnected(), false);
  assert.equal(proxy.getSessionId(), undefined);
  assert.equal(proxy.getWorkspaceData(), undefined);
});

test("unavailable workspace inspection never falls back to a sess read", async t => {
  const server = await upstream(t);
  const { SessProxy } = loadSource("src/Runtime/VSCR/sess/sessProxy.ts");
  const proxy = new SessProxy({ runtimeHostPath, upstreamPipePath: server.endpoint });
  t.after(() => proxy.dispose());
  const r = await connectR(t, await proxy.start());
  send(r.socket, attach);
  await waitFor(() => server.messages.length);
  assert.deepEqual(r.messages, []);
  const request = { jsonrpc: "2.0", id: "poll", method: "workspace", params: {} };
  send(server.sockets[0], request);
  await waitFor(() => r.messages.length);
  assert.deepEqual(r.messages, [request]);
  const reply = { jsonrpc: "2.0", id: "poll", error: { code: -32603, message: "unavailable" } };
  send(r.socket, reply);
  await waitFor(() => server.messages.length === 2);
  assert.deepEqual(server.messages[1], reply);
  assert.equal(proxy.getWorkspaceData(), undefined);
});

test("late workspace responses cannot restore a disconnected session", async () => {
  const { SessProxy } = loadSource("src/Runtime/VSCR/sess/sessProxy.ts");
  const proxy = new SessProxy({ runtimeHostPath, upstreamPipePath: "/not-connected" });
  const socket = { destroyed: false, destroy() { this.destroyed = true; } };
  proxy.rSocket = socket;
  let completeWorkspace;
  proxy.setWorkspaceDataListener(undefined, () => new Promise(resolve => { completeWorkspace = resolve; }));
  const pending = proxy.requestWorkspace();
  proxy.dispose();
  completeWorkspace({ search: [".GlobalEnv"], globalenv: {} });
  await pending;
  assert.equal(proxy.getWorkspaceData(), undefined);
});


test("sess proxy accepts multiple bounded JSON-RPC messages in one chunk", () => {
  const { SessProxy } = loadSource("src/Runtime/VSCR/sess/sessProxy.ts");
  const proxy = new SessProxy({ runtimeHostPath, upstreamPipePath: "unused" });
  const line = "x".repeat(9 * 1024 * 1024);
  let handled = 0;
  const remaining = proxy.forwardLines("", `${line}\n${line}\n`,
    { write() { handled++; return true; } }, {});
  assert.equal(remaining, "");
  assert.equal(handled, 2, "the limit must apply per message, not to the whole batch");
});

test("sess proxy closes sockets before unbounded JSON lines accumulate", () => {
  const { SessProxy } = loadSource("src/Runtime/VSCR/sess/sessProxy.ts");
  const proxy = new SessProxy({ runtimeHostPath, upstreamPipePath: "unused" });
  const connections = [{ destroyed: false, destroy() { this.destroyed = true; } },
    { destroyed: false, destroy() { this.destroyed = true; } }];
  proxy.rSocket = connections[0];
  proxy.upstreamSocket = connections[1];
  const remainder = proxy.forwardLines("x".repeat(16 * 1024 * 1024),
    Buffer.from("b"), connections[1], connections[0]);
  assert.equal(remainder, "");
  assert.ok(connections.every((socket) => socket.destroyed));
});

for (const direction of ["R to vscode-R", "vscode-R to R"]) {
  test(`sess proxy applies backpressure and resumes delivery: ${direction}`, { timeout: 10000 }, async (t) => {
    const server = await upstream(t);
    const { SessProxy } = loadSource("src/Runtime/VSCR/sess/sessProxy.ts");
    const proxy = new SessProxy({ runtimeHostPath, upstreamPipePath: server.endpoint });
    proxy.setWorkspaceDataListener(undefined, async () => workspace);
    t.after(() => proxy.dispose());
    const r = await connectR(t, await proxy.start());
    send(r.socket, attach);
    await waitFor(() => proxy.getWorkspaceData() && server.messages.length);
    const fromR = direction === "R to vscode-R";
    const sender = fromR ? r.socket : server.sockets[0];
    const receiver = fromR ? server.sockets[0] : r.socket;
    const source = fromR ? proxy.rSocket : proxy.upstreamSocket;
    const target = fromR ? proxy.upstreamSocket : proxy.rSocket;
    const messages = fromR ? server.messages : r.messages;
    receiver.pause();
    for (let index = 0; index < 64; index++) {
      send(sender, { jsonrpc: "2.0", method: "bulk", params: { index, text: "x".repeat(256 * 1024) } });
    }
    await waitFor(() => source.isPaused());
    await delay(30);
    assert.ok(target.writableLength <= target.writableHighWaterMark + 257 * 1024,
      "stop queuing after the first write that fills the destination");
    receiver.resume();
    await waitFor(() => messages.filter((message) => message.method === "bulk").length === 64);
    assert.deepEqual(messages.filter((message) => message.method === "bulk").map((message) => message.params.index),
      Array.from({ length: 64 }, (_, index) => index));
    await waitFor(() => !source.isPaused());
    assert.equal(proxy.isConnected(), true);

    // Hold a final batch in the proxy's writable queue. No later data event
    // may be needed to flush its remainder after the destination drains.
    const finalBatch = [
      { method: "final", params: { index: 0, text: "x".repeat(128 * 1024) } },
      { method: "final", params: { index: 1, text: "café 😀" } },
      { method: "final", params: { index: 2, text: "done" } },
    ];
    target.cork();
    sender.write(finalBatch.map((message) => JSON.stringify(message) + "\n").join(""));
    await waitFor(() => source.isPaused());
    target.uncork();
    await waitFor(() => messages.filter((message) => message.method === "final").length === 3);
    assert.deepEqual(messages.filter((message) => message.method === "final"), finalBatch);
    await waitFor(() => !source.isPaused());
    assert.equal(proxy.isConnected(), true);
  });
}

test("sess proxy retains the rest of a batch when a write applies backpressure", async (t) => {
  const { Writable } = require("node:stream");
  const { SessProxy } = loadSource("src/Runtime/VSCR/sess/sessProxy.ts");
  const proxy = new SessProxy({ runtimeHostPath, upstreamPipePath: "unused" });
  let release;
  const written = [];
  const target = new Writable({ highWaterMark: 1, write(chunk, _encoding, callback) {
    written.push(chunk.toString());
    release = callback;
  } });
  t.after(() => target.destroy());
  let pauses = 0;
  const source = { pause() { pauses++; } };
  const lines = [1, 2, 3].map((index) => `${JSON.stringify({ method: "test", index })}\n`);
  const handled = [];
  const handle = (line) => { handled.push(JSON.parse(line).index); };
  let remaining = proxy.forwardLines("", lines.join("") + '{"partial":', target, source, handle);
  for (let index = 0; index < lines.length; index++) {
    assert.equal(target.writableLength, Buffer.byteLength(lines[index]));
    assert.deepEqual(handled, [1, 2, 3].slice(0, index + 1));
    assert.equal(remaining, lines.slice(index + 1).join("") + '{"partial":');
    const drained = once(target, "drain");
    release();
    await drained;
    remaining = proxy.forwardLines(remaining, "", target, source, handle);
  }
  assert.deepEqual(written, lines);
  assert.ok(pauses >= 3);
  assert.equal(target.destroyed, false);
});

test("a busy workspace update waits for a live main prompt and then stops refreshing", async t => {
  const server = await upstream(t);
  const fixture = integrationFixture(t, { endpoint: server.endpoint });
  const integration = fixture.create();
  await integration.prepareStart({});
  fixture.host.rProcess = { sessionId: randomUUID() };
  integration.afterRuntimeStarted();
  let reads = 0;
  fixture.host.runtimeBackend.inspectMemberNames = async () => {
    const str = ++reads === 1 ? "function(oldArg)" : "function(newArg)";
    return { status: "workspace", data: { search: [], globalenv: { f: { type: "closure", str } } } };
  };
  const r = await connectR(t, integration.connection.pipePath);
  send(r.socket, attach);
  await waitFor(() => integration.getCachedWorkspaceData()?.revision === 1);
  fixture.host.mode = "executing";
  fixture.host.promptReady = false;
  send(r.socket, { method: "workspace_updated" });
  await waitFor(() => integration.getCachedWorkspaceData()?.stale);
  assert.equal(reads, 1);
  fixture.host.mode = "ready";
  fixture.host.promptReady = true;
  integration.handleMainPrompt();
  await waitFor(() => !integration.getCachedWorkspaceData()?.stale);
  assert.equal(integration.getCachedWorkspaceData().globalenv.f.str, "function(newArg)");
  integration.handleMainPrompt();
  assert.equal(reads, 2);
  assert.deepEqual(r.messages, []);
});

test("workspace notifications during a read coalesce into one fresh snapshot", async t => {
  const { SessProxy } = loadSource("src/Runtime/VSCR/sess/sessProxy.ts");
  const proxy = new SessProxy({ upstreamPipePath: "unused" });
  proxy.rSocket = { destroy() {} };
  t.after(() => proxy.dispose());
  let release, reads = 0;
  const seen = [];
  proxy.setWorkspaceDataListener(data => seen.push(data), () =>
    ++reads === 1 ? new Promise(resolve => { release = resolve; }) : Promise.resolve(workspace));
  const first = proxy.requestWorkspace();
  proxy.handleRLine('{"method":"workspace_updated"}');
  proxy.handleRLine('{"method":"workspace_updated"}');
  assert.equal(reads, 1);
  release({ ...workspace, globalenv: { old: {} } });
  assert.deepEqual(await first, workspace);
  assert.deepEqual(seen, [workspace]);
  assert.equal(reads, 2);
});

test("a displaced workspace read retries at idle with a bounded budget and cancels on detach", async t => {
  const { SessProxy } = loadSource("src/Runtime/VSCR/sess/sessProxy.ts");
  const proxy = new SessProxy({ upstreamPipePath: "unused" });
  proxy.rSocket = { destroy() {} };
  t.after(() => proxy.dispose());
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const tick = async () => {
    t.mock.timers.tick(1000);
    await new Promise(resolve => setImmediate(resolve));
  };
  let reads = 0, result = workspace;
  proxy.setWorkspaceDataListener(undefined, async () => { reads++; return result; });
  await proxy.requestWorkspace();
  result = undefined;
  const missed = await proxy.requestWorkspace();
  assert.equal(missed.stale, true);
  assert.equal(missed.revision, 1, "a missed snapshot cannot cancel the interactive request");
  result = { ...workspace, globalenv: { changed: {} } };
  await tick();
  assert.deepEqual(proxy.getWorkspaceData().globalenv, result.globalenv);
  assert.equal(proxy.getWorkspaceData().stale, undefined);
  assert.equal(reads, 3);
  const recovered = proxy.getWorkspaceData();
  result = undefined;
  await proxy.requestWorkspace();
  for (let i = 0; i < 5; i++) await tick();
  assert.equal(reads, 6, "only two idle retries before waiting for a new prompt");
  result = { ...workspace, globalenv: { changed: {} } };
  proxy.resumeWorkspace();
  await tick();
  assert.equal(reads, 7);
  assert.deepEqual(proxy.getWorkspaceData(), recovered, "identical data keeps the active completion valid");
  result = undefined;
  await proxy.requestWorkspace();
  proxy.setWorkspaceDataListener(undefined);
  await tick();
  assert.equal(reads, 8, "no more reads after the listener detaches");
});

test("concurrent workspace reads share one native request without writing to R", async () => {
  const { SessProxy } = loadSource("src/Runtime/VSCR/sess/sessProxy.ts");
  const proxy = new SessProxy({ runtimeHostPath, upstreamPipePath: "unused" });
  let reads = 0;
  proxy.rSocket = { writableNeedDrain: true, destroy() {} };
  proxy.setWorkspaceDataListener(undefined, async () => { reads++; return workspace; });
  assert.deepEqual(await Promise.all([proxy.requestWorkspace(), proxy.requestWorkspace()]), [workspace, workspace]);
  assert.equal(reads, 1);
  proxy.dispose();
});

test("a silent sess connection cannot evict the active R session or receive its requests", async (t) => {
  const server = await upstream(t);
  const { SessProxy } = loadSource("src/Runtime/VSCR/sess/sessProxy.ts");
  const proxy = new SessProxy({ runtimeHostPath, upstreamPipePath: server.endpoint });
  proxy.setWorkspaceDataListener(undefined, async () => workspace);
  t.after(() => proxy.dispose());
  const endpoint = await proxy.start();
  const r = await connectR(t, endpoint);
  send(r.socket, attach);
  await waitFor(() => proxy.getWorkspaceData());
  const original = proxy.rSocket;
  const silent = await connectR(t, endpoint);
  await delay(100);
  assert.equal(proxy.rSocket, original);
  assert.equal(server.sockets.length, 1);
  assert.deepEqual(await proxy.requestWorkspace(), workspace);
  assert.deepEqual(silent.messages, []);
});

test("sess admission bounds pending clients and expires trickled attachment attempts", { timeout: 10000 }, async (t) => {
  const server = await upstream(t);
  const { SessProxy } = loadSource("src/Runtime/VSCR/sess/sessProxy.ts");
  const proxy = new SessProxy({ runtimeHostPath, upstreamPipePath: server.endpoint });
  proxy.setWorkspaceDataListener(undefined, async () => workspace);
  t.after(() => proxy.dispose());
  const endpoint = await proxy.start();
  const r = await connectR(t, endpoint);
  send(r.socket, attach);
  await waitFor(() => proxy.getWorkspaceData());
  const candidates = [];
  for (let index = 0; index < 8; index++) candidates.push(await connectR(t, endpoint));
  const socketErrors = [];
  // Expiry may break an in-flight write before close. events.once("close")
  // rejects on that error, even though the proxy is closing as intended.
  const closed = Promise.all(candidates.map(({ socket }) => new Promise((resolve) => {
    socket.on("error", (error) => socketErrors.push(error));
    socket.once("close", resolve);
  })));
  const excess = await connectR(t, endpoint);
  await waitFor(() => excess.socket.destroyed);
  const trickleSocket = candidates[0].socket;
  const stopTrickling = () => clearInterval(timer);
  const timer = setInterval(() => {
    if (trickleSocket.destroyed || !trickleSocket.writable) {
      stopTrickling();
      return;
    }
    trickleSocket.write(" ");
  }, 100);
  trickleSocket.once("error", stopTrickling);
  trickleSocket.once("close", stopTrickling);
  t.after(stopTrickling);
  await closed;
  stopTrickling();
  for (const error of socketErrors) {
    assert.ok(["EPIPE", "ECONNRESET"].includes(error.code), `Unexpected socket error: ${error}`);
  }
  assert.equal(proxy.pendingRSockets.size, 0);
  assert.equal(server.sockets.length, 1);
  assert.equal(proxy.getSessionId(), attach.params.session_id);
  assert.deepEqual(await proxy.requestWorkspace(), workspace);
});

test("sess admission rejects malformed and oversized first messages without replacing R", async (t) => {
  const server = await upstream(t);
  const { SessProxy } = loadSource("src/Runtime/VSCR/sess/sessProxy.ts");
  const proxy = new SessProxy({ runtimeHostPath, upstreamPipePath: server.endpoint });
  proxy.setWorkspaceDataListener(undefined, async () => workspace);
  t.after(() => proxy.dispose());
  const endpoint = await proxy.start();
  const r = await connectR(t, endpoint);
  send(r.socket, attach);
  await waitFor(() => proxy.getWorkspaceData());
  for (const input of ["not JSON\n", '{"method":"workspace_updated"}\n',
    '{"method":"attach","params":null}\n', "x".repeat(16 * 1024 * 1024 + 1)]) {
    const candidate = await connectR(t, endpoint);
    // Closing an oversized stream can race with the sender's remaining writes.
    candidate.socket.on("error", () => {});
    candidate.socket.write(input);
    await waitFor(() => candidate.socket.destroyed);
    assert.equal(proxy.getSessionId(), attach.params.session_id);
    assert.equal(r.socket.destroyed, false);
  }
  assert.equal(server.sockets.length, 1);
});

test("sess admission preserves the existing message-size allowance", async (t) => {
  const server = await upstream(t);
  const { SessProxy } = loadSource("src/Runtime/VSCR/sess/sessProxy.ts");
  const proxy = new SessProxy({ runtimeHostPath, upstreamPipePath: server.endpoint });
  proxy.setWorkspaceDataListener(undefined, async () => workspace);
  t.after(() => proxy.dispose());
  const r = await connectR(t, await proxy.start());
  const message = { ...attachV2, params: { ...attachV2.params, extra: "x".repeat(1024 * 1024 + 1) } };
  send(r.socket, message);
  await waitFor(() => server.messages.some((message) => message.method === "attach"));
  assert.deepEqual(server.messages.find((message) => message.method === "attach"), message);
  assert.equal(proxy.getSessionId(), attachV2.params.session_id);
});

test("sess admission preserves fragmented Unicode attach and coalesced following messages", async (t) => {
  const server = await upstream(t);
  const { SessProxy } = loadSource("src/Runtime/VSCR/sess/sessProxy.ts");
  const proxy = new SessProxy({ runtimeHostPath, upstreamPipePath: server.endpoint });
  proxy.setWorkspaceDataListener(undefined, async () => workspace);
  t.after(() => proxy.dispose());
  const r = await connectR(t, await proxy.start());
  const message = { ...attachV2, params: { ...attachV2.params, wd: "/café/😀" } };
  const following = { jsonrpc: "2.0", method: "help", params: { text: "preserved 😀" } };
  const data = Buffer.from(`\n${JSON.stringify(message)}\n${JSON.stringify(following)}\n`);
  const split = data.indexOf(Buffer.from("😀")) + 1;
  r.socket.write(data.subarray(0, split));
  await delay(10);
  assert.equal(proxy.isConnected(), false);
  const nextSplit = data.lastIndexOf(Buffer.from("😀")) + 1;
  r.socket.write(data.subarray(split, nextSplit));
  await delay(10);
  r.socket.write(data.subarray(nextSplit));
  await waitFor(() => server.messages.length >= 2);
  assert.deepEqual(server.messages.slice(0, 2), [message, following]);
  assert.equal(proxy.getSessionId(), message.params.session_id);
  const pending = await connectR(t, proxy.getPipePath());
  const closed = once(pending.socket, "close");
  proxy.dispose();
  await closed;
  assert.equal(proxy.pendingRSockets.size, 0);
});

test("Windows read-only named-pipe client cannot evict R or read session requests", {
  skip: process.platform !== "win32", timeout: 90000,
}, async (t) => {
  const server = await upstream(t);
  const { SessProxy } = loadSource("src/Runtime/VSCR/sess/sessProxy.ts");
  const proxy = new SessProxy({ runtimeHostPath, upstreamPipePath: server.endpoint });
  proxy.setWorkspaceDataListener(undefined, async () => workspace);
  t.after(() => proxy.dispose());
  const endpoint = await proxy.start();
  const r = await connectR(t, endpoint);
  send(r.socket, attach);
  await waitFor(() => proxy.getWorkspaceData());
  const original = proxy.rSocket;
  // Use a real read-only Windows handle; Node's net clients request duplex access.
  // The helper bounds PowerShell startup separately; the admission deadline
  // below stays short even if the runner takes a long time to launch it.
  const result = await runPowerShell(`
    [Console]::Error.WriteLine('Connecting read-only pipe client')
    $pipe = [System.IO.Pipes.NamedPipeClientStream]::new('.', $env:VRC_TEST_PIPE, [System.IO.Pipes.PipeDirection]::In, [System.IO.Pipes.PipeOptions]::Asynchronous)
    try {
      $pipe.Connect(3000)
      [Console]::Error.WriteLine('Connected; waiting for admission rejection')
      $buffer = [byte[]]::new(1)
      $read = $pipe.ReadAsync($buffer, 0, 1)
      if (!$read.Wait(7000)) { throw 'Read-only pipe client did not receive EOF after the admission deadline' }
      if ($read.Result -eq 0) { [Console]::WriteLine(-1) } else { [Console]::WriteLine($buffer[0]) }
    } finally { $pipe.Dispose() }
  `, { env: { ...process.env, VRC_TEST_PIPE: endpoint.slice("\\\\.\\pipe\\".length) }, signal: t.signal });
  assert.equal(result.stdout.trim(), "-1", "the read-only client must receive EOF without session bytes");
  assert.equal(proxy.rSocket, original);
  assert.equal(proxy.getSessionId(), attach.params.session_id);
  assert.deepEqual(await proxy.requestWorkspace(), workspace);
});

test("Windows sess pipe grants access only to its local owner across instances", {
  skip: process.platform !== "win32", timeout: 90000,
}, async (t) => {
  const server = await upstream(t);
  const { SessProxy } = loadSource("src/Runtime/VSCR/sess/sessProxy.ts");
  const proxy = new SessProxy({ runtimeHostPath, upstreamPipePath: server.endpoint });
  proxy.setWorkspaceDataListener(undefined, async () => workspace);
  t.after(() => proxy.dispose());
  const endpoint = await proxy.start();
  // Inspect several fresh instances, including ones Node creates after start.
  const result = await runPowerShell(`
    $owner = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value
    for ($i = 0; $i -lt 6; $i++) {
      $pipe = [System.IO.Pipes.NamedPipeClientStream]::new('.', $env:VRC_TEST_PIPE, [System.IO.Pipes.PipeDirection]::InOut)
      try {
        $pipe.Connect(3000)
        $security = $pipe.GetAccessControl()
        if (!$security.AreAccessRulesProtected) { throw 'Pipe DACL is not protected' }
        $rules = $security.GetAccessRules($true, $true, [System.Security.Principal.SecurityIdentifier])
        $allowed = @($rules | Where-Object { $_.AccessControlType -eq 'Allow' })
        $denied = @($rules | Where-Object { $_.AccessControlType -eq 'Deny' })
        if ($allowed.Count -ne 1 -or $allowed[0].IdentityReference.Value -ne $owner) { throw 'Unexpected pipe access grant' }
        if ($denied.Count -ne 1 -or $denied[0].IdentityReference.Value -ne 'S-1-5-2') { throw 'Network logons are not denied' }
      } finally { $pipe.Dispose() }
    }
    [Console]::WriteLine('owner-only')
  `, { env: { ...process.env, VRC_TEST_PIPE: endpoint.slice("\\\\.\\pipe\\".length) }, signal: t.signal, timeout: 10000 });
  assert.equal(result.stdout.trim(), "owner-only");
  assert.equal(server.sockets.length, 0, "permission inspection must not attach a session");
  const r = await connectR(t, endpoint);
  send(r.socket, attach);
  await waitFor(() => proxy.getWorkspaceData());
  assert.equal(proxy.getSessionId(), attach.params.session_id);
});

test("Windows sess startup fails closed if pipe permissions cannot be set", {
  skip: process.platform !== "win32",
}, async (t) => {
  const { SessProxy } = loadSource("src/Runtime/VSCR/sess/sessProxy.ts");
  const proxy = new SessProxy({ runtimeHostPath: path.join(os.tmpdir(), randomUUID() + ".exe"), upstreamPipePath: "unused" });
  t.after(() => proxy.dispose());
  await assert.rejects(proxy.start());
  assert.equal(proxy.getPipePath(), undefined);
  assert.equal(proxy.server, undefined);
  assert.equal(proxy.isConnected(), false);
});

test('console-owned proxy launch failure ends startup without an additional integration warning', async t => {
  const native = loadSource('src/Runtime/sessions/sessionFailure.ts');
  const failure = new native.SessionFailure('attachment', 'launch', 'EACCES');
  const fixture = integrationFixture(t, { endpoint: 'upstream' }, {}, {
    '../../sessions/sessionFailure': native,
    './sessProxy': { SessProxy: class { async start() { throw failure; } dispose() {} } },
  });
  await assert.rejects(fixture.create().prepareStart({}), error => error === failure);
  assert.deepEqual(fixture.warnings, [], 'runtime startup owns the single notification');
  assert.deepEqual(fixture.preparations, []);
});

for (const stage of ['helper', 'timeout']) test(`optional proxy ${stage} failure still permits R startup`, async t => {
  const native = loadSource('src/Runtime/sessions/sessionFailure.ts');
  const fixture = integrationFixture(t, { endpoint: 'upstream' }, {}, {
    '../../sessions/sessionFailure': native,
    './sessProxy': { SessProxy: class { async start() { throw new native.SessionFailure('attachment', stage); } dispose() {} } },
  });
  await fixture.create().prepareStart({});
  assert.equal(fixture.warnings.length, 1);
  assert.match(fixture.warnings[0], /without.*session|remains usable/);
});

for (const trigger of windows ? ['handleRuntimeState'] : ['attachRuntime', 'handleHostConnected', 'setActive']) test(`${trigger} consumes launch rejection and records only an integration failure`, async t => {
  const native = loadSource('src/Runtime/sessions/sessionFailure.ts');
  const { SessionAttachment } = loadSource('src/Runtime/sessions/sessionAttachment.ts');
  const fixture = integrationFixture(t, { endpoint: 'upstream' }, {}, {
    '../../sessions/sessionFailure': native,
    './sessProxy': { SessProxy: class { async start() { throw new native.SessionFailure('attachment', 'launch', 'EACCES'); } dispose() {} } },
  });
  fixture.host.attachment = new SessionAttachment();
  fixture.host.attachment.runtimeReady = true;
  const integration = fixture.create();
  integration.reconnectPending = trigger !== 'attachRuntime';
  if (trigger === 'handleHostConnected') integration.active = true;
  integration[trigger](true);
  await waitFor(() => fixture.host.attachment.failure);
  assert.equal(fixture.warnings.length, 1);
  assert.equal(fixture.host.attachment.failure.stage, 'vscode-r');
  assert.equal(fixture.host.attachment.runtimeReady, true);
  assert.equal(integration.reconnectRetryBlocked, true);
});

test("CI cancels superseded branch builds instead of retaining a queue", () => {
  const fs = require("node:fs");
  const path = require("node:path");
  for (const workflow of ["ci.yml", "build-sidecar.yml"]) {
    const source = fs.readFileSync(path.join(__dirname, "../../.github/workflows", workflow), "utf8");
    assert.match(source.replace(/\r\n/g, "\n"), /^concurrency:\s*\n  group: .*github\.workflow.*\n  cancel-in-progress: true$/m);
  }
});


for (const manual of [false, true]) {
  test(`${manual ? 'manual' : 'automatic'} vscode-R attachment stops at the safe retry limit and preserves the console`, async t => {
    const fixture = integrationFixture(t, { endpoint: 'unavailable-upstream' });
    const runtime = { sessionId: randomUUID() };
    fixture.host.rProcess = runtime;
    fixture.host.runtimeBackend.close = () => assert.fail('vscode-R failure must not close R');
    const integration = fixture.create();
    const terminal = { name: 'retry console' };
    integration.setTerminal(terminal);
    integration.handleMainPrompt();
    await waitFor(() => fixture.terminalIntegrations.has(terminal));
    let result;
    if (manual) result = fixture.terminalIntegrations.get(terminal).attach({
      isCancellationRequested: false, onCancellationRequested: () => ({ dispose() {} }),
    });
    else integration.setActive(true);
    await waitFor(() => fixture.commands.length === 1);
    t.mock.timers.enable({ apis: ['setTimeout'] });
    for (let attempt = 1; attempt <= (windows ? 1 : 3); attempt++) {
      await waitFor(() => fixture.commands.length === attempt);
      // A slow R command must finish before its confirmation timeout and retry.
      t.mock.timers.tick(5000);
      assert.equal(fixture.commands.length, attempt);
      fixture.host.mode = 'ready';
      integration.handleMainPrompt();
      t.mock.timers.tick(1499);
      assert.equal(fixture.commands.length, attempt);
      t.mock.timers.tick(1);
    }
    await waitFor(() => fixture.warnings.length === 1);
    if (manual) assert.equal(await result, false);
    assert.match(fixture.warnings[0], windows ? /after 1 attempt.*console remains usable/ : /after 3 attempts.*console remains usable/);
    assert.equal(fixture.commands.length, windows ? 1 : 3);
    assert.equal(fixture.host.rProcess, runtime);
    assert.equal(fixture.host.mode, 'ready');
    assert.equal(integration.reconnectRetryBlocked, true);
    assert.ok(fixture.preparations.every(preparation => preparation.disposed));
    for (let i = 0; i < 4; i++) integration.handleMainPrompt();
    t.mock.timers.tick(10000);
    await delay(10);
    assert.equal(fixture.commands.length, windows ? 1 : 3);
    assert.equal(fixture.warnings.length, 1);
    assert.equal(fixture.host.runtimeBackend.sendSessionCommand(runtime, { type: 'submit', code: '1 + 1' }), true);
    assert.equal(fixture.commands.at(-1).code, '1 + 1');
  });
}

test('third vscode-R attachment succeeds and ignores acceptance for an earlier attempt', async t => {
  const server = await upstream(t);
  let reference;
  const fixture = integrationFixture(t, { endpoint: server.endpoint }, { getSessionReference: () => reference });
  fixture.host.rProcess = { sessionId: randomUUID() };
  const integration = fixture.create();
  integration.setActive(true, { name: 'retry success' });
  integration.handleMainPrompt();
  await waitFor(() => fixture.commands.length === 1);
  const endpoints = [integration.connection.pipePath];
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (let attempt = 1; attempt < 3; attempt++) {
    fixture.host.mode = 'ready'; integration.handleMainPrompt();
    t.mock.timers.tick(1500);
    if (windows) {
      await waitFor(() => integration.reconnectRetryBlocked);
      integration.requestAttachment();
    }
    await waitFor(() => fixture.commands.length === attempt + 1);
    endpoints.push(integration.connection.pipePath);
  }
  assert.equal(new Set(endpoints).size, 3, 'each failed endpoint is retired');
  const r = await connectR(t, endpoints[2]);
  send(r.socket, attachV2);
  await waitFor(() => integration.proxy.getSessionId());
  fixture.emitConnection({ kind: 'connected', session: {
    sessionId: attachV2.params.session_id, connectionId: 'stale', attachmentId: fixture.preparations[0].attachmentId,
  } });
  assert.equal(integration.reconnectPending, true);
  reference = { sessionId: attachV2.params.session_id, connectionId: 'current', attachmentId: fixture.preparations[2].attachmentId };
  fixture.emitConnection({ kind: 'connected', session: reference });
  await waitFor(() => !integration.reconnectOperation);
  fixture.host.mode = 'ready'; integration.handleMainPrompt();
  t.mock.timers.tick(10000);
  await delay(10);
  assert.equal(integration.reconnectPending, false);
  assert.equal(fixture.commands.length, 3);
  assert.equal(fixture.warnings.length, windows ? 2 : 0);
  assert.equal(fixture.activationOptions.at(-1).connectionId, 'current');
});

test('preparation failures and confirmation timeout share the three-attempt limit', async t => {
  let preparations = 0;
  const fixture = integrationFixture(t, { endpoint: 'upstream' }, {
    prepareAttachment: async () => {
      if (++preparations === 1) throw new Error('temporary failure');
      if (preparations === 2) return undefined;
      return { scriptPath: '/prepared.R', command: 'source("/prepared.R")', attachmentId: 'third', dispose() {} };
    },
  });
  fixture.host.rProcess = { sessionId: randomUUID() };
  const integration = fixture.create();
  integration.handleMainPrompt(); integration.setActive(true);
  await waitFor(() => fixture.commands.length === 1);
  assert.equal(preparations, 3);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  fixture.host.mode = 'ready'; integration.handleMainPrompt(); t.mock.timers.tick(1500);
  await waitFor(() => fixture.warnings.length === 1);
  assert.equal(preparations, 3);
  assert.equal(fixture.commands.length, 1);
});

test('user input defers remaining attempts without resetting the attempt count', async t => {
  const fixture = integrationFixture(t, { endpoint: 'upstream' });
  fixture.host.rProcess = { sessionId: randomUUID() };
  const integration = fixture.create();
  integration.handleMainPrompt(); integration.setActive(true);
  await waitFor(() => fixture.commands.length === 1);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (let attempt = 1; attempt <= 3; attempt++) {
    fixture.host.mode = 'ready'; integration.handleMainPrompt();
    fixture.host.inputState.text = 'unfinished';
    t.mock.timers.tick(1500);
    await waitFor(() => !integration.reconnectOperation);
    assert.equal(fixture.commands.length, attempt);
    assert.equal(fixture.host.inputState.text, 'unfinished');
    fixture.host.inputState.text = '';
    integration.handleMainPrompt();
    if (windows) { assert.equal(integration.reconnectRetryBlocked, true); break; }
    if (attempt < 3) await waitFor(() => fixture.commands.length === attempt + 1);
  }
  assert.equal(fixture.commands.length, windows ? 1 : 3);
  assert.equal(fixture.warnings.length, 1);
});

for (const stop of ['UI detach', 'runtime exit']) {
  test(`${stop} stops retries while waiting for vscode-R confirmation`, async t => {
    const fixture = integrationFixture(t, { endpoint: 'upstream' });
    fixture.host.rProcess = { sessionId: randomUUID() };
    const integration = fixture.create();
    const terminal = { name: 'cancel retry' };
    integration.setTerminal(terminal); integration.handleMainPrompt();
    await waitFor(() => fixture.terminalIntegrations.has(terminal));
    const result = fixture.terminalIntegrations.get(terminal).attach({
      isCancellationRequested: false,
      onCancellationRequested: () => ({ dispose() {} }),
    });
    await waitFor(() => fixture.commands.length === 1);
    t.mock.timers.enable({ apis: ['setTimeout'] });
    fixture.host.mode = 'ready'; integration.handleMainPrompt();
    if (stop === 'UI detach') integration.disposeUi();
    else integration.handleRuntimeExit();
    assert.equal(await result, false);
    t.mock.timers.tick(10000);
    await waitFor(() => !integration.reconnectOperation);
    assert.equal(fixture.commands.length, 1);
    assert.deepEqual(fixture.warnings, []);
  });
}

test('managed background reattachment waits for live runtime state and retries without focus', async t => {
  const { SessionAttachment } = loadSource('src/Runtime/sessions/sessionAttachment.ts');
  const fixture = integrationFixture(t, { endpoint: 'unavailable-upstream' });
  fixture.host.rProcess = { sessionId: randomUUID() };
  fixture.host.attachment = new SessionAttachment(true);
  const integration = fixture.create();
  integration.handleMainPrompt(); // Replayed historical prompt is insufficient.
  integration.setActive(true);
  await delay(20);
  assert.equal(fixture.commands.length, 0);
  integration.setActive(false);
  fixture.host.attachment.runtimeReady = true;
  integration.handleRuntimeState();
  integration.handleMainPrompt();
  await waitFor(() => fixture.commands.length === 1);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (let attempt = 1; attempt <= (windows ? 1 : 3); attempt++) {
    await waitFor(() => fixture.commands.length === attempt);
    t.mock.timers.tick(5000);
    assert.equal(fixture.commands.length, attempt, 'no second command while R is executing');
    fixture.host.mode = 'ready'; integration.handleMainPrompt();
    t.mock.timers.tick(1500);
  }
  const result = await fixture.host.attachment.result;
  assert.equal(result.status, 'failed'); assert.equal(result.stage, 'vscode-r');
  assert.equal(fixture.commands.length, windows ? 1 : 3);
  assert.deepEqual(fixture.warnings, [], 'manager owns the batch notification');
  assert.equal(fixture.host.mode, 'ready');
});

for (const edit of ['Ctrl+C', 'Escape', 'Backspace', 'Delete', 'history']) {
test(`clearing input typed during attachment with ${edit} resumes pending attachment without a prompt or refocus`, async t => {
  const { createTerminal, runtime } = require('../helpers/submission-terminal.cjs');
  const { SessionAttachment } = loadSource('src/Runtime/sessions/sessionAttachment.ts');
  const { terminal, commands } = createTerminal();
  const fixture = integrationFixture(t, { endpoint: 'upstream' });
  terminal.extensionPath = path.resolve(__dirname, '../..');
  terminal.attachment = new SessionAttachment(true);
  terminal.attachment.runtimeReady = true;
  terminal.rProcess = { sessionId: randomUUID() };
  terminal.inputState.insertText('unsent <- 42');
  const integration = fixture.create(terminal.runtimeHostAdapter);
  const { RTerminal } = loadSource('src/Terminal/rTerminal.ts', {
    vscode: { EventEmitter: class {}, workspace: { getConfiguration: () => ({ get: (_key, fallback) => fallback }) } },
    './rTerminal/lang': {},
    './rTerminal/runtime': { ...runtime, notifyRuntimeInputChanged: () => integration.handleInputChanged() },
  });
  Object.setPrototypeOf(terminal, RTerminal.prototype);
  integration.handleRuntimeState(); integration.handleMainPrompt();
  await delay(20);
  assert.deepEqual(commands, []);
  if (edit === 'Ctrl+C') terminal.handleInput('\x03');
  if (edit === 'Escape') { terminal.handleInput('\x1b'); terminal.handleInput('\x1b'); }
  if (edit === 'Backspace') terminal.handleInput('\x7f'.repeat(terminal.inputState.text.length));
  if (edit === 'Delete') { terminal.inputState.cursorPosition = 0; terminal.handleInput('\x1b[3~'.repeat(terminal.inputState.text.length)); }
  if (edit === 'history') terminal.inputState.applyHistoryEntry(null);
  assert.equal(terminal.inputState.text, '');
  await waitFor(() => commands.length === 1);
  assert.equal(commands.length, 1, 'clearing the draft should wake the pending safe attachment');
  assert.equal(commands[0].type, 'submit');
  assert.equal(terminal.attachment.state, 'pending');
});
}

test('input changes preserve attachment safety and the exhausted retry limit', async t => {
  const fixture = integrationFixture(t, { endpoint: 'upstream' });
  fixture.host.rProcess = { sessionId: randomUUID() };
  const integration = fixture.create();
  integration.handleMainPrompt();
  integration.managedRequest = true;
  for (const unsafe of [
    { mode: 'executing' }, { mode: 'reply' }, { promptReady: false }, { promptKind: 'cont' },
    { activeSubmission: {} }, { submissionPending: true }, { inputState: { text: 'still editing' } },
    { hasPendingInput: () => true },
  ]) {
    const previous = Object.fromEntries(Object.keys(unsafe).map(key => [key, fixture.host[key]]));
    Object.assign(fixture.host, unsafe);
    integration.handleInputChanged();
    await delay(5);
    assert.equal(fixture.commands.length, 0);
    Object.assign(fixture.host, previous);
  }
  integration.reconnectRetryBlocked = true;
  integration.reconnectAttempts = 3;
  integration.handleInputChanged();
  await delay(10);
  assert.equal(fixture.commands.length, 0);
  assert.equal(integration.reconnectAttempts, 3);
});

for (const deferred of ['busy', 'typed input', 'typed input with refocus', 'busy with host event', 'cancelled']) test(`explicit helper Retry survives deferred attachment: ${deferred}`, async t => {
  let blocked = true;
  const { fixture: broker } = require('../helpers/broker-helper.cjs');
  const f = broker(({ reply }) => reply(Buffer.alloc(0)), () => blocked && Object.assign(new Error('denied'), { code: 'EACCES' }));
  const native = f.native, helper = '/extension/bundled/bin/R_CONSOLE_HOST.exe';
  const secure = () => new f.security.PipeSecuritySelection().member().secure(helper, '\\\\.\\pipe\\vscode-r-console-abcdef012345');
  await assert.rejects(secure()); blocked = false;
  const { SessionAttachment } = loadSource('src/Runtime/sessions/sessionAttachment.ts');
  const fixture = integrationFixture(t, { endpoint: 'upstream' }, {}, {
    '../../sessions/sessionFailure': native,
    './sessProxy': { SessProxy: class extends loadSource("src/Runtime/VSCR/sess/sessProxy.ts").SessProxy {
      async start() { await secure(); return 'private-pipe'; }
    } },
  });
  fixture.host.rProcess = { sessionId: randomUUID() };
  fixture.host.attachment = new SessionAttachment(true); fixture.host.attachment.runtimeReady = true;
  const integration = fixture.create(); integration.handleMainPrompt();
  if (deferred.startsWith('typed input')) fixture.host.inputState.text = 'unfinished'; else fixture.host.mode = 'executing';
  native.retryNativeHost(helper, () => integration.requestAttachment());
  assert.equal(f.launches.length, 1);
  if (deferred.endsWith('refocus')) integration.setActive(true);
  if (deferred.endsWith('host event')) { integration.active = true; integration.handleHostConnected(); }
  if ((windows && deferred !== 'cancelled') || deferred.includes(' with ')) {
    await waitFor(() => f.launches.length === 2 || fixture.host.attachment.failure);
    assert.equal(f.launches.length, 2);
    assert.equal(fixture.commands.length, 0, 'proxy recovery cannot submit R code while input or execution is pending');
  }
  if (deferred === 'cancelled') integration.disposeUi();
  fixture.host.mode = 'ready'; fixture.host.inputState.text = ''; integration.handleMainPrompt();
  if (deferred === 'cancelled') { await delay(20); assert.equal(f.launches.length, 1); }
  else {
    await waitFor(() => fixture.commands.length === 1 || fixture.host.attachment.failure);
    assert.equal(f.launches.length, 2);
    assert.equal(fixture.commands.length, 1, 'deferred Retry reaches upstream preparation and submits its attachment command');
    assert.equal(fixture.host.attachment.failure, undefined);
  }
});

test('Windows secures ten real proxies with one short-lived helper while R is busy', { skip: !windows, timeout: 15000 }, async t => {
  const cp = require('node:child_process');
  const children = [];
  const { PipeSecuritySelection } = loadSource('src/Runtime/sessions/windowsHelper.ts', {
    child_process: { ...cp, spawn(file, args, options) {
      assert.deepEqual(args, ['--secure-session-pipes']);
      const child = cp.spawn(file, args, options);
      children.push(child);
      return child;
    } },
  });
  const { SessionAttachment } = loadSource('src/Runtime/sessions/sessionAttachment.ts');
  const selection = new PipeSecuritySelection();
  const fixture = integrationFixture(t, { endpoint: 'upstream' });
  const sessions = Array.from({ length: 10 }, (_, index) => {
    const attachment = new SessionAttachment(true);
    attachment.pipe = selection.member();
    const host = { ...fixture.host, attachment, mode: 'executing', rProcess: { sessionId: randomUUID() },
      inputState: { text: index % 2 ? 'typing' : '' } };
    return { host, integration: fixture.create(host) };
  });
  const start = ({ host, integration }) => {
    host.attachment.runtimeReady = true;
    integration.handleRuntimeState();
    integration.handleRuntimeState();
  };
  sessions.slice(0, 4).forEach(start);
  await waitFor(() => sessions.slice(0, 4).every(({ integration }) => integration.connection));
  assert.equal(children.length, 1);
  assert.equal(children[0].exitCode, null);
  sessions.slice(4).forEach(start);
  await waitFor(() => sessions.every(({ integration }) => integration.connection));
  await waitFor(() => children[0].exitCode === 0);
  assert.equal(new Set(sessions.map(({ integration }) => integration.connection.pipePath)).size, 10);
  assert.equal(fixture.commands.length, 0);
  assert.equal(fixture.discoveries(), 1);
  sessions[0].host.mode = 'ready';
  sessions[0].integration.handleMainPrompt();
  await waitFor(() => fixture.commands.length === 1);
  assert.equal(children.length, 1);
});

for (const replacementCount of [0, 3]) test(`Windows grouped explicit Retry after helper exit replaces ${replacementCount} pipes on demand`, {
  skip: !windows, timeout: 15000,
}, async t => {
  const cp = require('node:child_process'), children = [];
  const observed = { ...cp, spawn(file, args, options) {
    assert.deepEqual(args, ['--secure-session-pipes']);
    const child = cp.spawn(file, args, options);
    children.push(child);
    return child;
  } };
  const { PipeSecuritySelection } = loadSource('src/Runtime/sessions/windowsHelper.ts', { child_process: observed });
  const { SessionAttachment } = loadSource('src/Runtime/sessions/sessionAttachment.ts');
  const reusable = new Set();
  let retrying = false;
  const fixture = integrationFixture(t, { endpoint: 'upstream' }, {
    prepareAttachment: async ({ connection }) => {
      if (!retrying && reusable.has(connection.endpoint)) return undefined;
      return { scriptPath: '/prepared.R', command: 'source("/prepared.R")', attachmentId: randomUUID(), dispose() {} };
    },
  }, { child_process: observed });
  const original = new PipeSecuritySelection();
  const sessions = Array.from({ length: 4 }, () => {
    const attachment = new SessionAttachment(true);
    attachment.pipe = original.member();
    const host = { ...fixture.host, attachment, mode: 'executing', rProcess: { sessionId: randomUUID() }, inputState: { text: '' } };
    return { host, integration: fixture.create(host) };
  });
  for (const { host, integration } of sessions) {
    host.attachment.runtimeReady = true;
    integration.handleRuntimeState();
  }
  await waitFor(() => sessions.every(({ integration }) => integration.connection));
  await waitFor(() => children[0].exitCode === 0);
  assert.equal(children.length, 1);
  const endpoints = sessions.map(({ integration }) => integration.connection.pipePath);
  endpoints.slice(replacementCount).forEach(endpoint => reusable.add(endpoint));

  for (const { host, integration } of sessions) {
    host.mode = 'ready'; integration.handleMainPrompt();
  }
  await waitFor(() => sessions.every(({ host, integration }) => integration.submitted || host.attachment.state === 'failed'));
  assert.equal(fixture.commands.length, replacementCount);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const { host, integration } of sessions.slice(0, replacementCount)) {
    host.mode = 'ready'; integration.handleMainPrompt();
  }
  t.mock.timers.tick(1500);
  await waitFor(() => sessions.every(({ host }) => host.attachment.state === 'failed'));
  t.mock.timers.reset();
  for (const { integration } of sessions) {
    integration.setActive(true); integration.setActive(false);
    integration.handleMainPrompt(); integration.handleInputChanged();
  }
  await delay(10);
  assert.equal(children.length, 1, 'failed attachment never launches an automatic replacement helper');
  assert.equal(fixture.commands.length, replacementCount);

  retrying = true;
  const retry = new PipeSecuritySelection();
  const members = sessions.map(() => retry.member());
  sessions.forEach(({ host, integration }, index) => {
    host.mode = 'executing';
    host.attachment.pipe = members[index];
    host.attachment.begin('vscode-r');
    integration.requestAttachment();
  });
  await waitFor(() => sessions.every(({ integration }) => integration.connection));
  await waitFor(() => children.every(child => child.exitCode === 0));
  assert.equal(children.length, replacementCount ? 2 : 1, 'all fresh pipes share one new helper; usable pipes require none');
  sessions.forEach(({ integration }, index) => {
    if (index < replacementCount) assert.notEqual(integration.connection.pipePath, endpoints[index]);
    else assert.equal(integration.connection.pipePath, endpoints[index]);
  });
  assert.equal(fixture.commands.length, replacementCount, 'security finishes while R is busy without submitting more commands');
});

test('Windows only resumes exhausted same-pipe preparation through deliberate sess recovery', { skip: !windows }, async t => {
  const endpoints = [];
  const fixture = integrationFixture(t, { endpoint: 'upstream' }, {
    prepareAttachment: async ({ connection }) => { endpoints.push(connection.endpoint); return undefined; },
  });
  fixture.host.rProcess = { sessionId: randomUUID() };
  const integration = fixture.create(), terminal = { name: 'retry' };
  integration.setActive(true, terminal); integration.handleMainPrompt();
  await waitFor(() => integration.reconnectRetryBlocked && fixture.terminalIntegrations.has(terminal));
  assert.equal(endpoints.length, 3);
  for (let index = 0; index < 4; index++) {
    integration.setActive(false); integration.setActive(true);
    integration.handleInputChanged(); integration.handleMainPrompt(); integration.handleHostConnected();
  }
  await delay(10);
  assert.equal(endpoints.length, 3);
  assert.equal(integration.reconnectAttempts, 3);
  assert.equal(await fixture.terminalIntegrations.get(terminal).attach({
    isCancellationRequested: false, onCancellationRequested: () => ({ dispose() {} }),
  }), false);
  assert.equal(endpoints.length, 6);
  assert.equal(new Set(endpoints).size, 1);
  assert.deepEqual(fixture.commands, []);
});
