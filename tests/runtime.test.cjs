const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const net = require("node:net");
const { setTimeout: delay } = require("node:timers/promises");
const { test } = require("node:test");
const loadSource = require("./helpers/load-source.cjs");
const { trackReplayCreation } = require("./helpers/persistent-session.cjs");
const { BACKEND_PROTOCOL_VERSION } = loadSource("src/Runtime/backend/backendProtocol.ts");

// Each caller awaits runtime registration before checking first-open discovery.
async function discoverSession(storage, sessionId) {
  const records = await storage.discover();
  assert.ok([...records, ...storage.legacySessions].some(entry => entry.terminal.runtime.sessionId === sessionId),
    'a registered runtime must appear on the first discovery');
  return records;
}

test('library-path R errors discard partial snapshots and recover in the same session', { timeout: 30000 }, async t => {
  const { RustSidecarRuntimeBackend, getBundledRustSidecarPath } = loadSource('src/Runtime/backend/runtimeBackend.ts');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'r-console-library-boundary-'));
  const extra = path.join(directory, 'valid-library');
  fs.mkdirSync(extra);
  const rHome = execFileSync(process.env.R_TEST_EXECUTABLE || 'R', ['RHOME'], { encoding: 'utf8' }).trim();
  const rPath = path.join(rHome, 'bin', process.platform === 'win32' ? 'R.exe' : 'R');
  const env = { ...process.env, R_HOME: rHome };
  if (process.platform === 'linux') {
    env.LD_LIBRARY_PATH = [path.join(rHome, 'lib'), env.LD_LIBRARY_PATH].filter(Boolean).join(':');
  }
  const backend = new RustSidecarRuntimeBackend(getBundledRustSidecarPath(path.resolve(__dirname, '..')));
  const handle = backend.start([rPath, '--vanilla', '--quiet'], { cwd: directory, env });
  let output = '', failure, prompts = 0;
  const snapshots = [];
  t.after(async () => {
    const pid = backend.getPid(handle);
    backend.close(handle); backend.detach(handle);
    await delay(100);
    if (pid) { try { process.kill(pid, 'SIGKILL'); } catch {} }
    await fs.promises.rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  backend.attach(handle, {
    onStdout: text => { output += text; },
    onStderr: text => { output += text; },
    onError: error => { failure = error; },
    onControl: event => {
      if (event.type === 'prompt' && event.kind === 'main') prompts++;
      if (event.type === 'library-paths') snapshots.push(event.paths);
    },
  });
  const waitFor = async predicate => {
    const deadline = Date.now() + 10000;
    while (!predicate()) {
      if (failure) throw failure;
      assert.ok(Date.now() < deadline, output);
      await delay(20, undefined, { signal: t.signal });
    }
  };
  const submit = async code => {
    const before = prompts;
    assert.equal(backend.sendSessionCommand(handle, { type: 'submit', code }), true);
    await waitFor(() => prompts > before);
  };
  await waitFor(() => prompts > 0 && snapshots.length && backend.canUseSessionCommands(handle));
  const original = snapshots.at(-1);
  // Ordinary .libPaths() rejects bytes-encoded paths. Inject private R state
  // solely to exercise a native conversion error after one valid copied path.
  await submit(`saved_paths <- .libPaths(); good_path <- ${JSON.stringify(extra.replaceAll('\\', '/'))}; bad_path <- rawToChar(as.raw(255L)); Encoding(bad_path) <- "bytes"; lib_env <- environment(base::.libPaths); error_hits <- 0L; global_error_hits <- 0L; options(error = function() { error_hits <<- error_hits + 1L; cat("USER_ERROR_HANDLER_EXECUTED\\n") }); globalCallingHandlers(error = function(e) { global_error_hits <<- global_error_hits + 1L })`);
  const before = snapshots.length;
  await submit('assign(".lib.loc", c(good_path, bad_path), envir = environment(base::.libPaths))');
  assert.doesNotMatch(output, /USER_ERROR_HANDLER_EXECUTED|translating strings with "bytes"/);
  assert.equal(snapshots.length, before, 'a valid prefix must not replace the previous snapshot');
  assert.deepEqual(snapshots.at(-1), original);
  await submit('cat("LIBRARY_BOUNDARY_ALIVE:", 6 * 7, "\\n")');
  assert.match(output, /LIBRARY_BOUNDARY_ALIVE: 42/);
  assert.equal(snapshots.length, before);
  await submit('.libPaths(c(good_path, saved_paths))');
  assert.equal(snapshots.length, before + 1, 'the next valid snapshot must publish');
  assert.ok(snapshots.at(-1)[0].endsWith('/valid-library'));
  await submit('.libPaths(saved_paths)');
  assert.deepEqual(snapshots.at(-1), original);
  const restored = snapshots.length;
  // Evaluation failures need the same isolation as native conversion failures.
  // A nested R_tryEval would clear the calling handler around the outer guard.
  await submit('rm(".lib.loc", envir = lib_env); makeActiveBinding(".lib.loc", function(value) stop("INTERNAL_LIBRARY_EVAL"), lib_env)');
  assert.equal(snapshots.length, restored);
  assert.doesNotMatch(output, /USER_ERROR_HANDLER_EXECUTED|INTERNAL_LIBRARY_EVAL/);
  await submit('rm(".lib.loc", envir = lib_env); assign(".lib.loc", saved_paths, envir = lib_env); cat("INTERNAL_ERROR_HOOKS:", error_hits, global_error_hits, "\\n")');
  assert.match(output, /INTERNAL_ERROR_HOOKS: 0 0/);
  await submit('stop("USER_LIBRARY_GUARD_CONTROL")');
  await submit('cat("USER_ERROR_HOOKS:", error_hits, global_error_hits, "\\n"); options(error = NULL); globalCallingHandlers(NULL)');
  assert.match(output, /USER_ERROR_HANDLER_EXECUTED/);
  assert.match(output, /USER_ERROR_HOOKS: 1 1/);
  await submit('invisible(gc())');
  assert.equal(snapshots.length, restored, 'unchanged paths remain quiet after recovery');
});

test('runtime initialization registers discovery before authentication without waiting for replay storage', { timeout: 30000 }, async t => {
  const { RustSidecarRuntimeBackend, getBundledRustSidecarPath } = loadSource('src/Runtime/backend/runtimeBackend.ts');
  const opening = Promise.withResolvers(), release = Promise.withResolvers();
  const { PersistentSessionStorage, isProcessAlive } = loadSource('src/Runtime/sessions/persistentSessionRegistry.ts', {
    fs: { ...fs, promises: { ...fs.promises, open: async (target, flags, mode) => {
      if (flags === 'ax' && target.endsWith('.replay')) {
        opening.resolve();
        await release.promise;
      }
      return fs.promises.open(target, flags, mode);
    } } },
  });
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'r-console-initial-registration-'));
  const file = path.join(directory, `persistent-sessions-v${BACKEND_PROTOCOL_VERSION}.json`);
  const binary = getBundledRustSidecarPath(path.resolve(__dirname, '..'));
  const storage = new PersistentSessionStorage(file, undefined, undefined, binary);
  const created = trackReplayCreation(t, storage);
  const reader = new PersistentSessionStorage(file, undefined, undefined, binary);
  const backend = new RustSidecarRuntimeBackend(binary);
  const rHome = execFileSync(process.env.R_TEST_EXECUTABLE || 'R', ['RHOME'], { encoding: 'utf8' }).trim();
  const options = { rPath: path.join(rHome, 'bin', process.platform === 'win32' ? 'R.exe' : 'R'),
    rArgs: ['--vanilla', '--quiet'], bracketedPaste: true, cwd: directory };
  let registered = false, pid, failure, connection;
  const connect = backend.connectSocket.bind(backend);
  backend.connectSocket = async (...args) => {
    assert.equal(registered, true, 'registration must precede the first authenticated connection');
    return connect(...args);
  };
  const handle = backend.start([options.rPath, ...options.rArgs], {
    cwd: directory, env: { ...process.env, R_HOME: rHome },
    registerRuntime: async runtime => {
      pid = runtime.pid;
      await storage.registerRuntime(runtime, options);
      registered = true;
    },
  });
  t.after(async () => {
    release.resolve();
    await created();
    pid ??= backend.getPid(handle);
    backend.close(handle); backend.detach(handle);
    if (pid && isProcessAlive(pid)) { try { process.kill(pid, 'SIGKILL'); } catch {} }
    storage.dispose(); reader.dispose();
    await fs.promises.rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  backend.attach(handle, { onError: error => { failure = error; } });
  const deadline = Date.now() + 10000;
  while (!(connection = backend.getReconnectInfo(handle))) {
    if (failure) throw failure;
    assert.ok(Date.now() < deadline, 'initialization must complete');
    await delay(20, undefined, { signal: t.signal });
  }
  // Losing the client without ever saving replay must leave a discoverable runtime.
  await opening.promise;
  assert.equal(backend.canUseSessionCommands(handle), true);
  backend.detach(handle);
  assert.equal(fs.existsSync(file), false);
  assert.equal(fs.existsSync(storage.replay.filePath(connection)), false);
  const recovered = await reader.discover();
  assert.equal(recovered.length, 1, "first discovery after detach must find the runtime without Refresh");
  assert.deepEqual(recovered[0].terminal.runtime, connection);
  assert.deepEqual(recovered[0].terminal.options, options);
  assert.deepEqual(recovered[0].terminal.ui.replay.lines, []);
  release.resolve();
  await created();
  assert.equal(fs.statSync(storage.replay.filePath(connection)).size, 0, 'background creation can finish later');
});

test("a denied key broker leaves R usable, disables persistence, and exits on disconnect", {
  skip: process.platform !== "darwin", timeout: 30000,
}, async t => {
  const childProcess = require("node:child_process");
  const { sessionRegistryKeyEndpoints } = loadSource("src/Runtime/sessions/sessionRegistryKey.ts");
  const { RustSidecarRuntimeBackend, getBundledRustSidecarPath } = loadSource("src/Runtime/backend/runtimeBackend.ts", {
    child_process: { ...childProcess, spawn: (file, args, options) => {
      const [endpoint] = sessionRegistryKeyEndpoints({ sessionId: options.env.VSC_R_BACKEND_SESSION_ID, pid: process.pid });
      // Deny only this session's socket creation; all R and authenticated IPC operations remain available.
      const profile = `(version 1)(allow default)(deny file-write-create (literal ${JSON.stringify(endpoint)}))`;
      return childProcess.spawn("/usr/bin/sandbox-exec", ["-p", profile, file, ...args], options);
    } },
  });
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "r-console-ephemeral-"));
  const rHome = execFileSync(process.env.R_TEST_EXECUTABLE || "R", ["RHOME"], { encoding: "utf8" }).trim();
  const backend = new RustSidecarRuntimeBackend(getBundledRustSidecarPath(path.resolve(__dirname, "..")));
  const handle = backend.start([path.join(rHome, "bin", "R"), "--vanilla", "--quiet"],
    { cwd: directory, env: { ...process.env, R_HOME: rHome } });
  let pid, ready = false, output = "", failure;
  const notices = [];
  const alive = () => { try { process.kill(pid, 0); return true; } catch { return false; } };
  t.after(async () => {
    backend.close(handle);
    backend.detach(handle);
    if (pid && alive()) { try { process.kill(pid, "SIGKILL"); } catch {} }
    await fs.promises.rm(directory, { recursive: true, force: true });
  });
  backend.attach(handle, {
    onStdout: text => { output += text; },
    onControl: event => {
      if (event.type === "host-error") notices.push(event.message);
      if (event.type === "prompt" || (event.type === "session-state" && event.wait.kind === "top-level")) ready = true;
    },
    onError: error => { failure = error; },
  });
  async function waitFor(check) {
    const deadline = Date.now() + 10000;
    while (!check()) {
      if (failure) throw failure;
      assert.ok(Date.now() < deadline, "ephemeral runtime must make progress");
      await delay(20, undefined, { signal: t.signal });
    }
  }
  await waitFor(() => ready && backend.canUseSessionCommands(handle));
  pid = backend.getPid(handle);
  assert.ok(pid);
  assert.equal(backend.hasCapability(handle, "ephemeral-session"), true);
  assert.equal(backend.getReconnectInfo(handle), undefined);
  assert.match(notices.join("\n"), /Encrypted session persistence is unavailable/);
  assert.equal(backend.sendSessionCommand(handle, { type: "submit", code: 'cat("EPHEMERAL_OK\\n")' }), true);
  await waitFor(() => output.includes("EPHEMERAL_OK"));
  backend.detach(handle);
  await waitFor(() => !alive());
});

test(`a future protocol upgrade closes a real authenticated protocol ${BACKEND_PROTOCOL_VERSION} session`, { timeout: process.platform === "win32" ? 45000 : 30000 }, async t => {
  const { RustSidecarRuntimeBackend, getBundledRustSidecarPath } = loadSource("src/Runtime/backend/runtimeBackend.ts");
  const registry = loadSource("src/Runtime/sessions/persistentSessionRegistry.ts", {
    "../backend/backendProtocol": { BACKEND_PROTOCOL_VERSION: BACKEND_PROTOCOL_VERSION + 1 },
  });
  const { closeLegacySession } = loadSource("src/Runtime/sessions/legacySession.ts", { "./persistentSessionRegistry": registry });
  const { session: savedSession } = require("./helpers/persistent-session.cjs");
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "r-console-protocol-upgrade-"));
  const rHome = execFileSync(process.env.R_TEST_EXECUTABLE || "R", ["RHOME"], { encoding: "utf8" }).trim();
  const rPath = path.join(rHome, "bin", process.platform === "win32" ? "R.exe" : "R");
  const backend = new RustSidecarRuntimeBackend(getBundledRustSidecarPath(path.resolve(__dirname, "..")));
  const handle = backend.start([rPath, "--vanilla", "--quiet"], { cwd: directory, env: { ...process.env, R_HOME: rHome } });
  let pid;
  t.after(async () => {
    pid ??= backend.getPid(handle);
    backend.close(handle);
    backend.detach(handle);
    if (pid && registry.isProcessAlive(pid)) {
      try { process.kill(pid, "SIGKILL"); } catch {}
    }
    await fs.promises.rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  let ready = false;
  let failure;
  // A prompt can be replayed before the authenticated host-connected event.
  // Hold that event until the readiness wait encounters this ordering.
  let releaseConnection, sawPromptBeforeConnection = false;
  const control = backend.handleSessionControlEvent.bind(backend);
  backend.handleSessionControlEvent = (state, event) => {
    if (event.type === "host-connected") releaseConnection = () => control(state, event);
    else control(state, event);
  };
  backend.attach(handle, {
    onControl: event => {
      if (event.type === "prompt" || (event.type === "session-state" && event.wait.kind === "top-level")) ready = true;
    },
    onError: error => { failure = error; },
  });
  const deadline = Date.now() + 10000;
  let runtime;
  while (!ready || !(runtime = backend.getReconnectInfo(handle))) {
    if (failure) throw failure;
    assert.ok(Date.now() < deadline, "R and its authenticated reconnect information must be ready before upgrade cleanup");
    if (ready && releaseConnection) {
      assert.equal(backend.getReconnectInfo(handle), undefined);
      sawPromptBeforeConnection = true;
      releaseConnection();
      releaseConnection = undefined;
    }
    await delay(20, undefined, { signal: t.signal });
  }
  assert.ok(sawPromptBeforeConnection, "a prompt alone must not satisfy reconnect readiness");
  assert.equal(runtime.protocolVersion, BACKEND_PROTOCOL_VERSION);
  pid = runtime.pid;
  const entry = savedSession({ ...runtime, cwd: directory });
  assert.equal(registry.isLegacyConsoleRecord(entry), true);
  const binary = getBundledRustSidecarPath(path.resolve(__dirname, ".."));
  const { readSessionRegistryKey } = require("./helpers/runtime-reader.cjs");
  const keyReader = identity => readSessionRegistryKey(identity, binary);
  const { PersistentSessionStorage } = loadSource("src/Runtime/sessions/persistentSessionRegistry.ts");
  const file = path.join(directory, `persistent-sessions-v${BACKEND_PROTOCOL_VERSION}.json`);
  const current = new PersistentSessionStorage(file, keyReader, undefined, binary);
  t.after(() => current.dispose());
  await current.registerRuntime(entry.terminal.runtime, entry.terminal.options);
  assert.equal(await current.save([entry]), true);
  const replayFile = current.replay.filePath(entry.terminal.runtime);
  current.dispose();
  fs.unlinkSync(replayFile);
  backend.detach(handle);
  const upgraded = new registry.PersistentSessionStorage(path.join(directory, `persistent-sessions-v${BACKEND_PROTOCOL_VERSION + 1}.json`), keyReader, undefined, binary);
  t.after(() => upgraded.dispose());
  assert.deepEqual(await discoverSession(upgraded, handle.sessionId), [], "older protocols must not reattach");
  assert.equal(upgraded.legacySessions.length, 1, "memory discovery must preserve authenticated shutdown");
  await closeLegacySession(upgraded.legacySessions[0], binary);
  assert.equal(registry.isProcessAlive(pid), false);
});

test("real R evaluates, handles nested input and interrupts, reconnects, and shuts down", { timeout: 60000 }, async (t) => {
  const root = path.resolve(__dirname, "..");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "r-console-smoke-"));
  let backend;
  let session;
  let pid;
  const alive = () => {
    if (!pid) return false;
    try { process.kill(pid, 0); return true; } catch { return false; }
  };
  t.after(() => {
    try {
      if (session) {
        pid ??= backend.getPid(session);
        backend.close(session);
        backend.detach(session);
        if (alive()) process.kill(pid, "SIGKILL");
        fs.rmSync(path.join(os.tmpdir(), `r-console-session-${session.sessionId}.json`), { force: true });
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
  const profile = path.join(dir, "profile.R");
  fs.writeFileSync(profile, "options(r.console.smoke.profile = TRUE)\n");
  const rHome = execFileSync(process.env.R_TEST_EXECUTABLE || "R", ["RHOME"], { encoding: "utf8" }).trim();
  const rPath = path.join(rHome, "bin", process.platform === "win32" ? "R.exe" : "R");
  const settings = {
    executablePath: rPath,
    sessionWatcher: false,
    consoleArgs: ["--quiet", "--no-save", "--no-restore", "--no-site-file", "--no-environ"],
  };
  const { resolveRTerminalOptions } = loadSource("src/Terminal/rTerminal/options.ts", {
    vscode: {
      extensions: { getExtension: () => undefined },
      workspace: {
        getConfiguration: () => ({ get: (key) => settings[key] }),
        workspaceFolders: [{ uri: { fsPath: dir } }],
      },
      window: { showErrorMessage: (message) => { throw new Error(message); } },
    },
  });
  const options = resolveRTerminalOptions();
  assert.ok(options);
  const { RustSidecarRuntimeBackend, getBundledRustSidecarPath } = loadSource("src/Runtime/backend/runtimeBackend.ts");
  const binary = getBundledRustSidecarPath(root);
  assert.ok(fs.existsSync(binary), "Build and stage the sidecar before running test:runtime");
  backend = new RustSidecarRuntimeBackend(binary);
  let output = "";
  let failure;
  let stage = "startup";
  const diagnostics = [];
  const instrument = (runtime) => {
    const connect = runtime.connectSocket.bind(runtime);
    runtime.connectSocket = async (port, secret) => {
      try {
        const socket = await connect(port, secret);
        diagnostics.push(`authentication completed (socket destroyed: ${socket.destroyed})`);
        socket.once("close", () => diagnostics.push("authenticated socket closed"));
        return socket;
      } catch (error) {
        diagnostics.push(`authentication attempt: ${error.name}: ${error.message}`);
        throw error;
      }
    };
  };
  const events = [];
  const waitFor = async (predicate, label) => {
    const deadline = Date.now() + 10000;
    while (!predicate()) {
      if (failure) throw failure;
      assert.ok(Date.now() < deadline, `${label}\n${output.slice(-2000)}\n${diagnostics.slice(-15).join("\n")}`);
      await delay(20, undefined, { signal: t.signal });
    }
  };
  instrument(backend);
  const handlers = {
    onStdout: (text) => { output += text; },
    onStderr: (text) => { output += text; },
    onControl: (event) => { events.push(event); },
    onError: (error) => { failure = new Error(`${stage}: ${error.message}`, { cause: error }); },
  };
  const isPrompt = (event) => event.type === "prompt" && event.kind === "main";
  const submit = async (code, expected) => {
    stage = `submit: ${expected}`;
    const start = events.length;
    output = "";
    assert.equal(backend.sendSessionCommand(session, { type: "submit", code }), true);
    await waitFor(() => output.includes(expected) && events.slice(start).some(isPrompt), expected);
  };
  session = backend.start([rPath, ...options.rArgs], {
    cwd: dir,
    env: {
      ...options.env,
      R_PROFILE_USER: path.join(root, "resources/r/console-profile.R"),
      R_PROFILE_USER_OLD: profile,
    },
  });
  backend.attach(session, handlers);
  await waitFor(() => backend.canUseSessionCommands(session) && events.some((event) =>
    isPrompt(event) || (event.type === "session-state" && event.wait.kind === "top-level")), "startup");
  pid = backend.getPid(session);
  assert.ok(pid);
  stage = "invalid-client rejection";
  const bootstrap = path.join(os.tmpdir(), `r-console-session-${session.sessionId}.json`);
  assert.equal(fs.existsSync(bootstrap), false, "runtime connection information must never be written to a bootstrap file");
  const { readSessionConnection } = require("./helpers/runtime-reader.cjs");
  const sessionData = await readSessionConnection(session.sessionId, binary, pid);
  assert.equal(sessionData.authToken, undefined);
  assert.equal(sessionData.protocolVersion, BACKEND_PROTOCOL_VERSION);
  assert.equal(sessionData.runtimeVersion, require("../sidecar/pty-host/runtime-versions.json")[`${process.platform}-${process.arch}`]);

  // Wrong and missing credentials must not replace the authenticated console.
  for (const content of [Buffer.alloc(0), Buffer.from("unauthenticated"), Buffer.concat([
    Buffer.from([64, 0, 0, 0, 21, 0, 0, 0, 0, 0, 0, 0]),
    Buffer.from("0".repeat(64)),
  ])]) {
    await new Promise((resolve) => {
      const socket = net.createConnection({ host: "127.0.0.1", port: sessionData.port });
      socket.on("error", resolve);
      socket.resume(); // The authenticated server sends a challenge before reading input.
      socket.setTimeout(3000, () => socket.destroy());
      socket.on("connect", () => socket.end(content));
      socket.on("close", resolve);
    });
  }
  assert.equal(backend.canUseSessionCommands(session), true);
  // A peer holding an incomplete handshake cannot block the legitimate session.
  const stalled = net.createConnection({ host: "127.0.0.1", port: sessionData.port });
  stalled.on("error", () => {});
  stalled.resume();
  await new Promise((resolve) => stalled.once("connect", resolve));
  await submit('cat("AUTHENTICATED_CONSOLE_OK\\n")', "AUTHENTICATED_CONSOLE_OK");
  stage = "oversized outbound command";
  const beforeOversize = output.length;
  assert.equal(backend.sendSessionCommand(session, { type: "submit", code: "x".repeat(16 * 1024 * 1024 + 1) }), false);
  assert.match(output.slice(beforeOversize), /16 MiB backend frame limit.*Nothing was sent/);
  assert.equal(backend.canUseSessionCommands(session), true, "rejected commands must not disconnect R");
  await submit('cat("STILL_CONNECTED\\n")', "STILL_CONNECTED");
  // A real R command must update the frontend's library snapshot after the
  // main prompt, without asking sess or parsing the submitted R expression.
  const initialLibraries = events.filter(event => event.type === "library-paths").at(-1);
  assert.ok(initialLibraries?.paths.length, "initial active R libraries are published");
  const extraLibrary = path.join(dir, "runtime-library");
  fs.mkdirSync(extraLibrary);
  // R normalizes library paths (e.g. /var -> /private/var on macOS).
  // Compare filesystem identity rather than the original command string.
  const normalizeLibrary = value => fs.realpathSync.native(value).replaceAll("\\", "/").toLowerCase();
  const initialSnapshotCount = events.filter(event => event.type === "library-paths").length;
  await submit('baseline_dynamic_paths <- .libPaths(); .libPaths(c(' +
    JSON.stringify(extraLibrary) +
    ', baseline_dynamic_paths)); cat("RUNTIME_LIBRARY_ADDED\\n")', "RUNTIME_LIBRARY_ADDED");
  const addedLibraries = events.filter(event => event.type === "library-paths").at(-1);
  assert.ok(addedLibraries.paths.some(value =>
    normalizeLibrary(value) === normalizeLibrary(extraLibrary)),
    `added library must appear in R metadata (expected ${normalizeLibrary(extraLibrary)}, actual ${JSON.stringify(addedLibraries.paths)})`);
  assert.ok(events.filter(event => event.type === "library-paths").length > initialSnapshotCount);
  await submit('.libPaths(baseline_dynamic_paths); cat("RUNTIME_LIBRARY_REMOVED\\n")',
    "RUNTIME_LIBRARY_REMOVED");
  const restoredLibraries = events.filter(event => event.type === "library-paths").at(-1);
  assert.deepEqual(restoredLibraries.paths, initialLibraries.paths,
    "restoring R's original paths removes the temporary library from the snapshot");
  const restoredCount = events.filter(event => event.type === "library-paths").length;
  await submit('cat("RUNTIME_LIBRARY_UNCHANGED\\n")', "RUNTIME_LIBRARY_UNCHANGED");
  assert.equal(events.filter(event => event.type === "library-paths").length, restoredCount,
    "an unchanged library list must not generate redundant notifications");

  stage = "large output";
  await submit('cat(strrep("café 😀", 1024 * 1024)); cat("\\nLARGE_OUTPUT_DONE\\n")', "LARGE_OUTPUT_DONE");
  assert.ok(output.includes("café 😀".repeat(1024 * 1024)),
    "large output must arrive intact without disconnecting the frontend");
  assert.equal(backend.canUseSessionCommands(session), true);
  stalled.destroy();
  assert.equal(await backend.requestParseStatus(session, "x <- ("), 2);
  await submit('stopifnot(isTRUE(getOption("r.console.smoke.profile")), getOption("prompt") == "> "); answer <- 6 * 7; cat("ANSWER:", answer, "\\n")', "ANSWER: 42");
  await submit('stop("EXPECTED_SMOKE_ERROR")', "EXPECTED_SMOKE_ERROR");

  // R Console's locked options wrapper must forward unevaluated calls, as
  // used by renv::init() when installing its temporary error handler.
  // Preserve the three security-locked options for both argument forms.
  await submit(`
    local({
      old_error <- getOption("error")
      on.exit(options(error = old_error), add = TRUE)
      handler <- quote(cat("ERROR_HANDLER_MUST_NOT_EXECUTE\\n"))
      options(error = handler)
      stopifnot(identical(getOption("error"), handler))
      options(list(error = handler))
      stopifnot(identical(getOption("error"), handler))
      suppressWarnings(options(
        error = handler, prompt = "unsafe", continue = "unsafe", menu.graphics = TRUE
      ))
      stopifnot(
        identical(getOption("error"), handler),
        identical(getOption("prompt"), "> "),
        identical(getOption("continue"), "+ "),
        identical(getOption("menu.graphics"), FALSE)
      )
      suppressWarnings(options(list(
        error = handler, prompt = "unsafe", continue = "unsafe", menu.graphics = TRUE
      )))
      stopifnot(
        identical(getOption("error"), handler),
        identical(getOption("prompt"), "> "),
        identical(getOption("continue"), "+ "),
        identical(getOption("menu.graphics"), FALSE)
      )
      stopifnot(is.list(options("digits")))
      cat("ERROR_HANDLER_PRESERVED\\n")
    })
  `, "ERROR_HANDLER_PRESERVED");
  assert.doesNotMatch(output, /ERROR_HANDLER_MUST_NOT_EXECUTE/);


  await submit('test <- data.frame("中文" = 1); stopifnot(identical(names(test), "中文")); cat("UNICODE_COLUMN_OK\\n")', "UNICODE_COLUMN_OK");
  assert.doesNotMatch(output, /Warning/);
  assert.equal(await backend.requestParseStatus(session, '中文 <- "日本語 café 🙂"'), 1);
  await submit(`
    local({
      old <- options(warn = 2)
      on.exit(options(old))
      stopifnot(identical(names(test), "中文"), test$中文 == 1)
      中文 <- "日本語 café 🙂"
      stopifnot(identical(中文, r"(日本語 café 🙂)"))
      file <- "中文-🙂.txt"
      on.exit(unlink(file), add = TRUE)
      writeLines(中文, file, useBytes = TRUE)
      stopifnot(identical(readLines(file, encoding = "UTF-8"), 中文))
      cat("UNICODE:", 中文, "\\n")
    })
  `, "UNICODE: 日本語 café 🙂");

  const inputStart = events.length;
  assert.equal(backend.sendSessionCommand(session, { type: "submit", code: 'reply <- readline("SMOKE_INPUT>"); cat("REPLY:", reply, "\\n")' }), true);
  await waitFor(() => events.slice(inputStart).some((event) => event.type === "input-request"), "nested input");
  assert.equal(backend.sendSessionCommand(session, { type: "reply-input", text: "中文 café 🙂" }), true);
  await waitFor(() => output.includes("REPLY: 中文 café 🙂") && events.slice(inputStart).some(isPrompt), "nested reply");

  const busyStart = events.length;
  assert.equal(backend.sendSessionCommand(session, { type: "submit", code: "Sys.sleep(30)" }), true);
  await waitFor(() => events.slice(busyStart).some((event) => event.type === "busy" && event.value), "busy state");
  assert.equal(backend.sendSessionCommand(session, { type: "interrupt" }), true);
  await waitFor(() => events.slice(busyStart).some(isPrompt), "interrupt recovery");

  stage = "reconnect";
  const reconnect = backend.getReconnectInfo(session);
  assert.ok(reconnect);
  const { PersistentSessionStorage } = loadSource("src/Runtime/sessions/persistentSessionRegistry.ts");
  const { session: savedSession } = require("./helpers/persistent-session.cjs");
  const registryFile = path.join(dir, `persistent-sessions-v${BACKEND_PROTOCOL_VERSION}.json`);
  const { readSessionRegistryKey } = require("./helpers/runtime-reader.cjs");
  const keyReader = identity => readSessionRegistryKey(identity, binary);
  const registry = new PersistentSessionStorage(registryFile, keyReader, undefined, binary);
  assert.deepEqual(await registry.discover(), []);
  const saved = savedSession({ ...reconnect, cwd: dir });
  saved.terminal.ui.replay.lines = [output];
  saved.terminal.ui.inputText = "SENSITIVE_UNSUBMITTED_INPUT";
  await registry.registerRuntime(saved.terminal.runtime, saved.terminal.options);
  assert.equal(await registry.save([saved]), true);
  const replayFile = registry.replay.filePath(saved.terminal.runtime);
  registry.dispose();
  const encrypted = fs.readFileSync(replayFile, "utf8");
  for (const secret of ["SENSITIVE_UNSUBMITTED_INPUT", "REPLY: 中文 café 🙂", dir]) {
    assert.equal(encrypted.includes(secret), false, "session secrets must be encrypted on disk");
  }
  const { terminal: frontend } = require("./helpers/submission-terminal.cjs").createTerminal();
  frontend.runtimeBackend = backend;
  frontend.rProcess = session;
  frontend.options = saved.terminal.options;
  frontend.terminalState = frontend.createReplayTerminal();
  frontend.inputState.insertText("stop('UNSUBMITTED_DRAFT_EXECUTED')");
  const detachStart = events.length;
  const resumeExecution = path.join(dir, 'resume-execution');
  assert.equal(backend.sendSessionCommand(session, { type: "submit",
    code: `while (!file.exists(${JSON.stringify(resumeExecution)})) Sys.sleep(0.01); survived_detach <- 123` }), true);
  await waitFor(() => events.slice(detachStart).some(event => event.type === "busy" && event.value), "execution before detach");
  frontend.mode = "executing";
  const detached = frontend.detachPersistentSession();
  assert.ok(detached);
  assert.equal(frontend.inputState.text, "");
  assert.equal(detached.ui.inputText, undefined);
  assert.equal(alive(), true, "detach must preserve the R process");
  const restoredRegistry = new PersistentSessionStorage(registryFile, keyReader, undefined, binary);
  t.after(() => restoredRegistry.dispose());
  const restoredRecords = await discoverSession(restoredRegistry, session.sessionId);
  delete saved.terminal.ui.inputText;
  assert.deepEqual(await Promise.all(restoredRecords.map(entry => restoredRegistry.restoreReplay(entry))), [saved], "runtime memory key must recover the complete replay after reload");
  restoredRegistry.dispose();
  assert.equal(fs.existsSync(registryFile + ".credentials"), false, "credentials must stay in runtime memory");
  const wrongScope = new PersistentSessionStorage(path.join(dir, "another-window.json"), keyReader, undefined, binary);
  assert.deepEqual(await wrongScope.discover(), [], "a different window cannot discover this runtime");
  wrongScope.dispose();
  for (const replay of ['damaged', 'missing']) {
    if (replay === 'damaged') fs.writeFileSync(replayFile, '{damaged');
    else fs.unlinkSync(replayFile);
    const credentialsOnlyRegistry = new PersistentSessionStorage(registryFile, keyReader, undefined, binary);
    t.after(() => credentialsOnlyRegistry.dispose());
    const credentialsOnly = await discoverSession(credentialsOnlyRegistry, session.sessionId);
    credentialsOnly[0] = await credentialsOnlyRegistry.restoreReplay(credentialsOnly[0]);
    assert.equal(credentialsOnly.length, 1);
    assert.deepEqual(credentialsOnly[0].terminal.runtime, reconnect);
    assert.deepEqual(credentialsOnly[0].terminal.ui.replay.lines, []);
    assert.equal(credentialsOnly[0].terminal.ui.inputText, undefined);
    assert.equal(credentialsOnly[0].terminal.ui.promptReady, false);
    backend = new RustSidecarRuntimeBackend(binary);
    instrument(backend);
    session = backend.reconnect(credentialsOnly[0].terminal.runtime);
    events.length = 0;
    backend.attach(session, handlers);
    await waitFor(() => backend.canUseSessionCommands(session) && events.some(event => event.type === 'session-state') &&
      events.some(event => event.type === 'library-paths'), `${replay} replay initial reconnect state and library paths`);
    const initialState = events.find(event => event.type === 'session-state');
    assert.equal(initialState.busy, replay === 'damaged');
    assert.equal(initialState.wait.kind, replay === 'damaged' ? 'none' : 'top-level');
    if (replay === 'damaged') fs.writeFileSync(resumeExecution, '');
    await waitFor(() => backend.canUseSessionCommands(session) &&
      events.some(event => isPrompt(event) || (event.type === 'session-state' && event.wait.kind === 'top-level')),
    `${replay} replay becomes ready for input`);
    assert.deepEqual(events.filter(event => event.type === 'library-paths').at(-1)?.paths,
      initialLibraries.paths, 'reconnecting receives the most recent completed library snapshot');
    await submit(`cat("RESTORED_${replay}:", answer, "\\n")`, `RESTORED_${replay}: 42`);
    await submit('cat("DETACHED_EXECUTION:", survived_detach, "\\n")', "DETACHED_EXECUTION: 123");
    assert.doesNotMatch(output, /Error.*UNSUBMITTED_DRAFT_EXECUTED/);
    assert.equal(backend.getPid(session), pid);
    if (replay === 'damaged') {
      assert.equal(fs.readFileSync(replayFile, 'utf8'), '{damaged');
      backend.detach(session);
    }
    credentialsOnlyRegistry.dispose();
  }
  stage = "shutdown";
  backend.close(session);
  await waitFor(() => !alive(), "shutdown must terminate R");
  const endedRegistry = new PersistentSessionStorage(registryFile, keyReader, undefined, binary);
  t.after(() => endedRegistry.dispose());
  assert.deepEqual(await endedRegistry.discover(), [], "ended R sessions have no replay to reattach");
  assert.equal(await endedRegistry.cleanup(), true);
  assert.equal(fs.existsSync(replayFile), false, "the ended session must remove its replay file");
  assert.equal(fs.existsSync(registryFile + ".credentials"), false, "the last ended session must remove the credential file");
});

test('failed vscode-R attachment leaves real R evaluation available', { timeout: 30000 }, async t => {
  const { RustSidecarRuntimeBackend, getBundledRustSidecarPath } = loadSource('src/Runtime/backend/runtimeBackend.ts');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'r-console-sess-retry-'));
  const rHome = execFileSync(process.env.R_TEST_EXECUTABLE || 'R', ['RHOME'], { encoding: 'utf8' }).trim();
  const rPath = path.join(rHome, 'bin', process.platform === 'win32' ? 'R.exe' : 'R');
  const backend = new RustSidecarRuntimeBackend(getBundledRustSidecarPath(path.resolve(__dirname, '..')));
  const runtime = backend.start([rPath, '--vanilla', '--quiet'], { cwd: directory, env: { ...process.env, R_HOME: rHome } });
  const warnings = [];
  let attempts = 0, output = '', failure, integration, pid;
  // Model an upstream attachment command which finishes in R but never gets accepted by vscode-R.
  const session = {
    getConnectionInfo: async () => ({ endpoint: 'unavailable-vscode-r' }),
    prepareAttachment: async () => ({
      attachmentId: `attempt-${++attempts}`, scriptPath: '/unused',
      command: `cat("ATTACHMENT_ATTEMPT_${attempts}\\n")`, dispose() {},
    }),
    getSessionReference: () => undefined,
    onDidChangeSessionConnection: () => ({ dispose() {} }),
    registerTerminalIntegration: () => ({ dispose() {} }),
    activate: async () => false,
  };
  const { SessVscodeRIntegration } = loadSource('src/Runtime/VSCR/sess/integration.ts', {
    vscode: {
      extensions: { getExtension: () => ({ isActive: true, exports: { session } }) },
      workspace: { getConfiguration: () => ({ get: () => false }) },
      window: { showWarningMessage: message => warnings.push(message) },
    },
  });
  const host = {
    extensionPath: path.resolve(__dirname, '..'), rProcess: runtime, runtimeBackend: backend,
    mode: 'starting', promptReady: false, promptKind: 'main', activeSubmission: null,
    submissionPending: false, inputState: { text: '' }, onSessionDataChanged() {},
    clearPromptRenderTimer() {}, clearInputRender() {},
  };
  t.after(async () => {
    integration?.handleRuntimeExit();
    pid ??= backend.getPid(runtime);
    backend.close(runtime); backend.detach(runtime);
    if (pid) { try { process.kill(pid, 'SIGKILL'); } catch {} }
    await fs.promises.rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  backend.attach(runtime, {
    onStdout: text => { output += text; }, onError: error => { failure = error; },
    onControl: event => {
      if ((event.type === 'prompt' && event.kind === 'main') ||
          (event.type === 'session-state' && event.wait.kind === 'top-level')) {
        host.mode = 'ready'; host.promptReady = true;
        integration?.handleMainPrompt();
      }
    },
  });
  async function waitFor(check) {
    const deadline = Date.now() + 15000;
    while (!check()) {
      if (failure) throw failure;
      assert.ok(Date.now() < deadline, 'R runtime and attachment attempts must make progress');
      await delay(20, undefined, { signal: t.signal });
    }
  }
  await waitFor(() => host.promptReady && backend.canUseSessionCommands(runtime));
  pid = backend.getPid(runtime);
  integration = new SessVscodeRIntegration(host);
  integration.handleMainPrompt(); integration.setActive(true);
  await waitFor(() => warnings.length === 1);
  const limit = process.platform === 'win32' ? 1 : 3;
  assert.equal(attempts, limit);
  assert.match(warnings[0], new RegExp('after ' + limit + ' attempts?.*console remains usable'));
  if (process.platform === 'win32') {
    integration.setActive(false); integration.setActive(true);
    integration.handleMainPrompt(); integration.handleInputChanged();
  }
  assert.equal(host.mode, 'ready');
  for (let attempt = 1; attempt <= limit; attempt++) assert.ok(output.includes(`ATTACHMENT_ATTEMPT_${attempt}`));
  assert.equal(backend.sendSessionCommand(runtime, { type: 'submit', code: 'cat("STILL_USABLE:", 6 * 7, "\\n")' }), true);
  await waitFor(() => output.includes('STILL_USABLE: 42'));
  assert.equal(attempts, limit);
  assert.equal(backend.getPid(runtime), pid);
});

test('runtime connection loss and three failed IPC attempts preserve R for a later reconnect and verified close', { timeout: 30000 }, async t => {
  const { RustSidecarRuntimeBackend, getBundledRustSidecarPath } = loadSource('src/Runtime/backend/runtimeBackend.ts');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'r-console-ipc-retry-'));
  const rHome = execFileSync(process.env.R_TEST_EXECUTABLE || 'R', ['RHOME'], { encoding: 'utf8' }).trim();
  const rPath = path.join(rHome, 'bin', process.platform === 'win32' ? 'R.exe' : 'R');
  const backendPath = getBundledRustSidecarPath(path.resolve(__dirname, '..'));
  const original = new RustSidecarRuntimeBackend(backendPath);
  let activeSocket;
  const originalConnect = original.connectSocket.bind(original);
  original.connectSocket = async (...args) => (activeSocket = await originalConnect(...args));
  const runtime = original.start([rPath, '--vanilla', '--quiet'], { cwd: directory, env: { ...process.env, R_HOME: rHome } });
  let ready = false, output = '', failure, pid, retryBackend, retryHandle;
  async function waitFor(check) {
    const deadline = Date.now() + 10000;
    while (!check()) {
      if (failure) throw failure;
      assert.ok(Date.now() < deadline, 'persistent runtime must make progress');
      await delay(20, undefined, { signal: t.signal });
    }
  }
  const exits = [];
  const handlers = {
    onStdout: text => { output += text; }, onError: error => { failure = error; },
    onExit: code => exits.push(code),
    onControl: event => { if (event.type === 'session-state' && event.wait.kind === 'top-level' || event.type === 'prompt' && event.kind === 'main') ready = true; },
  };
  t.after(async () => {
    original.detach(runtime);
    if (retryHandle) retryBackend.detach(retryHandle);
    if (pid) { try { process.kill(pid, 'SIGKILL'); } catch {} }
    await fs.promises.rm(directory, { recursive: true, force: true });
  });
  original.attach(runtime, handlers);
  await waitFor(() => ready && original.canUseSessionCommands(runtime));
  pid = original.getPid(runtime);
  original.sendSessionCommand(runtime, { type: 'submit', code: 'survived_retry <- 42; cat("SAVED_RETRY_STATE\\n")' });
  await waitFor(() => output.includes('SAVED_RETRY_STATE'));
  activeSocket.destroy();
  await waitFor(() => failure !== undefined || exits.length > 0);
  assert.match(failure?.message ?? '', /connection was lost/);
  assert.deepEqual(exits, []);
  assert.equal(original.isAlive(runtime), true);
  const info = original.getReconnectInfo(runtime);
  assert.ok(info, 'connection loss must retain the original recovery identity');
  failure = undefined;
  original.detach(runtime);
  retryBackend = new RustSidecarRuntimeBackend(backendPath);
  retryHandle = retryBackend.reconnect(info);
  const connect = retryBackend.connectSocket.bind(retryBackend);
  let attempts = 0;
  retryBackend.connectSocket = async () => { attempts++; throw Object.assign(new Error('connection refused'), { code: 'ECONNREFUSED' }); };
  retryBackend.attach(retryHandle, { onControl: () => assert.fail('failed IPC must not expose session commands'), onError: error => { failure = error; } });
  await waitFor(() => failure !== undefined);
  assert.equal(attempts, 3);
  assert.equal(retryBackend.canUseSessionCommands(retryHandle), false);
  assert.doesNotThrow(() => process.kill(pid, 0));
  retryBackend.detach(retryHandle);
  retryBackend.connectSocket = connect;
  failure = undefined; ready = false;
  retryBackend.attach(retryHandle, handlers);
  await waitFor(() => ready && retryBackend.canUseSessionCommands(retryHandle));
  retryBackend.sendSessionCommand(retryHandle, { type: 'submit', code: 'cat("RECOVERED_VALUE:", survived_retry, "\\n")' });
  await waitFor(() => output.includes('RECOVERED_VALUE: 42'));
  // Detached close goes through the protected broker and authenticated IPC too.
  retryBackend.detach(retryHandle);
  await retryBackend.closeAndWait(retryHandle);
  assert.throws(() => process.kill(pid, 0), error => error.code === 'ESRCH');
});

test('ordinary persistent close preserves replay when shutdown is unavailable and verifies a later retry', {
  skip: process.platform === 'win32', timeout: 30000,
}, async t => {
  const { RustSidecarRuntimeBackend, getBundledRustSidecarPath } = loadSource('src/Runtime/backend/runtimeBackend.ts');
  const { PersistentSessionStorage, isProcessAlive } = loadSource('src/Runtime/sessions/persistentSessionRegistry.ts');
  const { createTerminal } = require('./helpers/submission-terminal.cjs');
  const { session: savedSession } = require('./helpers/persistent-session.cjs');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'r-console-ordinary-close-'));
  const file = path.join(directory, `persistent-sessions-v${BACKEND_PROTOCOL_VERSION}.json`);
  const binary = getBundledRustSidecarPath(path.resolve(__dirname, '..'));
  const storage = new PersistentSessionStorage(file, undefined, undefined, binary);
  const backend = new RustSidecarRuntimeBackend(binary);
  const rHome = execFileSync(process.env.R_TEST_EXECUTABLE || 'R', ['RHOME'], { encoding: 'utf8' }).trim();
  const options = { rPath: path.join(rHome, 'bin/R'), rArgs: ['--vanilla', '--quiet'], bracketedPaste: true, cwd: directory };
  let pid, handle;
  t.after(async () => {
    if (pid && isProcessAlive(pid)) { try { process.kill(pid, 'SIGCONT'); process.kill(pid, 'SIGKILL'); } catch {} }
    if (handle) backend.detach(handle);
    storage.dispose();
    await fs.promises.rm(directory, { recursive: true, force: true });
  });
  await storage.discover();
  handle = backend.start([options.rPath, ...options.rArgs], {
    cwd: directory, env: { ...process.env, R_HOME: rHome },
    registerRuntime: runtime => storage.registerRuntime(runtime, options),
  });
  let ready = false, failure;
  backend.attach(handle, { onControl: event => { if (event.type === 'prompt') ready = true; }, onError: error => { failure = error; } });
  const deadline = Date.now() + 10000;
  while (!ready || !backend.getReconnectInfo(handle)) {
    if (failure) throw failure;
    assert.ok(Date.now() < deadline);
    await delay(20, undefined, { signal: t.signal });
  }
  const runtime = backend.getReconnectInfo(handle); pid = runtime.pid;
  const entry = savedSession(runtime); entry.terminal.options = options;
  entry.terminal.ui.inputText = 'unsent_result <- 42';
  assert.equal(await storage.save([entry]), true);
  const replayFile = storage.replay.filePath(runtime), savedReplay = fs.readFileSync(replayFile);
  const { terminal } = createTerminal();
  terminal.runtimeBackend = backend; terminal.rProcess = handle;
  terminal.attachment = new (loadSource('src/Runtime/sessions/sessionAttachment.ts').SessionAttachment)();
  let released = false;
  terminal.releaseExtensionResources = async () => { released = true; };
  terminal.terminalState = { dispose() {} };
  // A stopped runtime and disconnected transport cannot accept shutdown.
  process.kill(pid, 'SIGSTOP');
  backend.sessionStates.get(handle).socket.destroy();
  await assert.rejects(terminal.forceClose());
  assert.equal(released, false);
  assert.equal(terminal.rProcess, handle);
  assert.equal(isProcessAlive(pid), true);
  assert.equal(backend.isAlive(handle), true);
  assert.deepEqual(fs.readFileSync(replayFile), savedReplay, 'failed shutdown retains the saved replay');
  process.kill(pid, 'SIGCONT');
  const [recovered] = await discoverSession(storage, handle.sessionId);
  assert.equal(recovered.terminal.runtime.sessionId, runtime.sessionId);
  assert.equal(recovered.terminal.ui.inputText, undefined);
  await terminal.forceClose();
  assert.equal(isProcessAlive(pid), false);
  assert.equal(released, true);
  assert.equal(terminal.rProcess, null);
  assert.equal(await storage.cleanup(), true);
  assert.equal(fs.existsSync(replayFile), false);
});

for (const shutdown of ['quit', 'manager', 'forced']) test(`${shutdown} shutdown removes its Unix broker endpoint${shutdown === 'forced' ? ' on discovery' : ''}`, {
  skip: process.platform === 'win32', timeout: 30000,
}, async t => {
  const { RustSidecarRuntimeBackend, getBundledRustSidecarPath } = loadSource('src/Runtime/backend/runtimeBackend.ts');
  const { sessionRegistryKeyEndpoints, readSessionConnection } = loadSource('src/Runtime/sessions/sessionRegistryKey.ts');
  const { isProcessAlive } = loadSource('src/Runtime/sessions/persistentSessionRegistry.ts');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'r-console-broker-shutdown-'));
  const backend = new RustSidecarRuntimeBackend(getBundledRustSidecarPath(path.resolve(__dirname, '..')));
  const rHome = execFileSync(process.env.R_TEST_EXECUTABLE || 'R', ['RHOME'], { encoding: 'utf8' }).trim();
  const rPath = path.join(rHome, 'bin/R');
  const env = { ...process.env, R_HOME: rHome };
  if (process.platform === 'linux') env.LD_LIBRARY_PATH = [path.join(rHome, 'lib'), env.LD_LIBRARY_PATH].filter(Boolean).join(':');
  const handle = backend.start([rPath, '--vanilla', '--quiet'], { cwd: directory, env });
  let ready = false, failure, runtime;
  t.after(async () => {
    backend.detach(handle);
    if (runtime && isProcessAlive(runtime.pid)) { try { process.kill(runtime.pid, 'SIGKILL'); } catch {} }
    if (runtime) for (const endpoint of sessionRegistryKeyEndpoints(runtime)) fs.rmSync(endpoint, { force: true });
    await fs.promises.rm(directory, { recursive: true, force: true });
  });
  backend.attach(handle, { onControl: event => { if (event.type === 'prompt') ready = true; }, onError: error => { failure = error; } });
  const deadline = Date.now() + 10000;
  while (!ready || !(runtime = backend.getReconnectInfo(handle))) {
    if (failure) throw failure;
    assert.ok(Date.now() < deadline, 'R must be ready');
    await delay(20, undefined, { signal: t.signal });
  }
  const endpoints = sessionRegistryKeyEndpoints(runtime);
  assert.ok(endpoints.some(endpoint => fs.existsSync(endpoint)));
  if (shutdown === 'manager') await backend.closeAndWait(handle);
  else {
    if (shutdown === 'forced') process.kill(runtime.pid, 'SIGKILL');
    else assert.equal(backend.sendSessionCommand(handle, { type: 'submit', code: 'q("no")' }), true);
    while (isProcessAlive(runtime.pid)) {
      assert.ok(Date.now() < deadline, 'R must exit');
      await delay(20, undefined, { signal: t.signal });
    }
  }
  if (shutdown === 'forced') {
    assert.ok(endpoints.some(endpoint => fs.existsSync(endpoint)), 'forced exit bypasses process cleanup');
    // Advance only the age calculation; no long sleep is needed to test the startup grace.
    const clock = Date.now;
    Date.now = () => clock() + 31000;
    // Linux may report a missing fallback after cleaning the refused endpoint.
    try { await assert.rejects(readSessionConnection(runtime.sessionId), error =>
      error.stage === 'transport' && ['ECONNREFUSED', 'ENOENT'].includes(error.code)); }
    finally { Date.now = clock; }
  }
  assert.equal(endpoints.some(endpoint => fs.existsSync(endpoint)), false, 'completed cleanup must unlink the broker');
});

test('failed startup shutdown keeps the live runtime for an explicit retry', { timeout: 30000 }, async t => {
  const { RustSidecarRuntimeBackend, getBundledRustSidecarPath } = loadSource('src/Runtime/backend/runtimeBackend.ts');
  const { isProcessAlive } = loadSource('src/Runtime/sessions/persistentSessionRegistry.ts');
  const { SessionAttachment } = loadSource('src/Runtime/sessions/sessionAttachment.ts');
  const { createTerminal, deferred, runtime } = require('./helpers/submission-terminal.cjs');
  const rHome = execFileSync(process.env.R_TEST_EXECUTABLE || 'R', ['RHOME'], { encoding: 'utf8' }).trim();
  const rPath = path.join(rHome, 'bin', process.platform === 'win32' ? 'R.exe' : 'R');
  const backend = new RustSidecarRuntimeBackend(getBundledRustSidecarPath(path.resolve(__dirname, '..')));
  const registering = deferred(), releaseRegistration = deferred();
  const handle = backend.start([rPath, '--vanilla', '--quiet'], {
    cwd: os.tmpdir(), env: { ...process.env, R_HOME: rHome },
    async registerRuntime(info) {
      registering.resolve(info);
      await releaseRegistration.promise;
      throw new Error('Registration did not complete');
    },
  });
  const { startup, initialCredential } = backend.sessionStates.get(handle);
  t.after(async () => {
    releaseRegistration.resolve();
    backend.detach(handle);
    const { runtime } = await startup;
    if (isProcessAlive(runtime.pid)) process.kill(runtime.pid, 'SIGKILL');
  });
  const { terminal } = createTerminal();
  terminal.runtimeBackend = backend;
  terminal.rProcess = handle;
  terminal.mode = 'starting';
  terminal.sessionHostConnected = false;
  terminal.attachment = new SessionAttachment();
  let cleanups = 0;
  terminal.releaseExtensionResources = async () => { cleanups++; };
  terminal.terminalState = { dispose() {} };
  const attach = t.mock.method(backend, 'attachSocket');
  runtime.attachRuntimeSession(terminal.runtimeHostAdapter, true, true);
  const { pid } = await registering.promise;

  // Route only the first shutdown handshake to a peer that closes immediately.
  const peer = net.createServer(socket => socket.end());
  await new Promise(resolve => peer.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => peer.close(resolve)));
  const connect = backend.connectSocket.bind(backend);
  const attempts = t.mock.method(backend, 'connectSocket');
  attempts.mock.mockImplementationOnce((info, credential) => connect({ ...info, port: peer.address().port }, credential));
  await assert.rejects(terminal.forceClose(), /closed before mutual authentication/);
  releaseRegistration.resolve();
  await attach.mock.calls[0].result;
  assert.equal(isProcessAlive(pid), true);
  assert.equal(terminal.rProcess, handle, 'the failed shutdown must retain the terminal runtime handle');
  assert.equal(terminal.isRunning(), true);
  assert.equal(backend.getReconnectInfo(handle), undefined);
  assert.equal(cleanups, 0);

  await terminal.forceClose({ prepare: () => assert.fail('startup retry must not need the Windows registry') });
  assert.equal(attempts.mock.callCount(), 2);
  assert.ok(attempts.mock.calls[1].arguments[1], 'retry must use the launch credential');
  assert.equal(isProcessAlive(pid), false);
  assert.ok(initialCredential.every(byte => byte === 0), 'verified shutdown must erase the launch credential');
  assert.equal(terminal.rProcess, null);
  assert.equal(cleanups, 1);
});

test('Windows loads the external math library only in the requested R process', {
  skip: process.platform !== 'win32', timeout: 60000,
}, async t => {
  const { RustSidecarRuntimeBackend, getBundledRustSidecarPath } = loadSource('src/Runtime/backend/runtimeBackend.ts');
  const backend = new RustSidecarRuntimeBackend(getBundledRustSidecarPath(path.resolve(__dirname, '..')));
  const home = execFileSync(process.env.R_TEST_EXECUTABLE || 'R', ['RHOME'], { encoding: 'utf8' }).trim();
  const bin = [path.join(home, 'bin', 'x64'), path.join(home, 'bin', 'arm64'), path.join(home, 'bin')]
    .find(folder => fs.existsSync(path.join(folder, 'R.dll')));
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'r-console-math-'));
  const folder = path.join(cwd, 'external math');
  fs.mkdirSync(folder);
  t.after(() => fs.promises.rm(cwd, { recursive: true, force: true, maxRetries: 10 }));
  const pair = ['Rblas.dll', 'Rlapack.dll'];
  for (const name of pair) fs.copyFileSync(path.join(bin, name), path.join(folder, name));

  async function run(externalMathLibraryFolder) {
    // Even an R argument matching the host flag must stay an R argument.
    const args = [path.join(home, 'bin', 'R.exe'), '--vanilla', '--quiet', '--args', '--external-math-dir', folder];
    const handle = backend.start(args, { cwd, env: { ...process.env, R_HOME: home }, externalMathLibraryFolder });
    let ready = false, output = '', error;
    backend.attach(handle, {
      onControl(event) {
        if (event.type === 'prompt' || (event.type === 'session-state' && event.wait.kind === 'top-level')) ready = true;
      },
      onStdout: text => { output += text; }, onStderr: text => { output += text; },
      onError: failure => { error = failure; },
    });
    const deadline = Date.now() + 10000;
    async function waitFor(check) {
      while (!check()) {
        if (error) throw error;
        assert.ok(Date.now() < deadline, output || 'R startup timed out');
        await delay(20, undefined, { signal: t.signal });
      }
    }
    try {
      await waitFor(() => ready && backend.canUseSessionCommands(handle));
      assert.ok(backend.sendSessionCommand(handle, { type: 'submit',
        code: '{ a <- matrix(c(5,2,2,4), 2); stopifnot(max(abs(a %*% solve(a) - diag(2))) < 1e-10); cat("MATH_OK") }',
      }));
      await waitFor(() => output.includes('MATH_OK'));
      const pid = backend.getPid(handle);
      const modules = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
        '[Console]::OutputEncoding = [Text.Encoding]::UTF8; ' +
        `(Get-Process -Id ${pid}).Modules | ForEach-Object { $_.FileName }`],
      { encoding: 'utf8', windowsHide: true }).trim().split(/\r?\n/);
      for (const name of [...pair, 'R.dll', 'Rgraphapp.dll', 'Riconv.dll']) {
        const expected = externalMathLibraryFolder && pair.includes(name) ? externalMathLibraryFolder : bin;
        const paths = modules.filter(file => path.basename(file).toLowerCase() === name.toLowerCase());
        assert.deepEqual(paths.map(file => fs.realpathSync.native(file).toLowerCase()),
          [fs.realpathSync.native(path.join(expected, name)).toLowerCase()], name);
      }
    } finally {
      if (backend.getPid(handle)) await backend.closeAndWait(handle);
      backend.detach(handle);
    }
  }

  await run(folder);
  await run(undefined);
  const linked = path.join(cwd, 'local junction');
  fs.symlinkSync(folder, linked, 'junction');
  await run(linked);
  await t.test('local file links keep the DLL names imported by R', async child => {
    const aliases = path.join(cwd, 'local links');
    fs.mkdirSync(aliases);
    for (const name of pair) {
      const target = path.join(cwd, 'local-' + name);
      fs.copyFileSync(path.join(bin, name), target);
      try {
        fs.symlinkSync(target, path.join(aliases, name), 'file');
      } catch (error) {
        if (error.code !== 'EPERM') throw error;
        return child.skip('Windows requires permission to create file symlinks');
      }
    }
    await run(aliases);
  });
  await assert.rejects(run('\\\\localhost\\share\\math'), /local drives.*Network drives/);
  fs.unlinkSync(path.join(folder, 'Rlapack.dll'));
  await assert.rejects(run(folder), /accessible local copies of Rblas\.dll and Rlapack\.dll/);
  fs.mkdirSync(path.join(folder, 'Rlapack.dll'));
  await assert.rejects(run(folder), /accessible local copies/);
  fs.rmdirSync(path.join(folder, 'Rlapack.dll'));
  // A BLAS-only library cannot serve as LAPACK just by renaming it.
  fs.copyFileSync(path.join(bin, 'Rblas.dll'), path.join(folder, 'Rlapack.dll'));
  await assert.rejects(run(folder), /Could not load the external math library/);
  await assert.rejects(run(bin), /dedicated.*R\.dll/);
});

function startShutdownSession(t) {
  const { RustSidecarRuntimeBackend, getBundledRustSidecarPath } = loadSource('src/Runtime/backend/runtimeBackend.ts');
  const { isProcessAlive } = loadSource('src/Runtime/sessions/persistentSessionRegistry.ts');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'r-console-shutdown-'));
  const rHome = execFileSync(process.env.R_TEST_EXECUTABLE || 'R', ['RHOME'], { encoding: 'utf8' }).trim();
  const rPath = path.join(rHome, 'bin', process.platform === 'win32' ? 'R.exe' : 'R');
  const backend = new RustSidecarRuntimeBackend(getBundledRustSidecarPath(path.resolve(__dirname, '..')));
  // Keep temporary files from a forced exit inside the test directory.
  const env = { ...process.env, R_HOME: rHome, TMPDIR: directory };
  if (process.platform === 'linux') env.LD_LIBRARY_PATH = [path.join(rHome, 'lib'), env.LD_LIBRARY_PATH].filter(Boolean).join(':');
  const handle = backend.start([rPath, '--vanilla', '--quiet'], { cwd: directory, env });
  const startup = backend.sessionStates.get(handle).startup;
  t.after(async () => {
    backend.detach(handle);
    const { runtime } = await startup;
    if (isProcessAlive(runtime.pid)) process.kill(runtime.pid, 'SIGKILL');
    await fs.promises.rm(directory, { recursive: true, force: true });
  });
  const observed = { ready: false, mainPrompts: 0, nested: false };
  let error;
  backend.attach(handle, {
    onControl(event) {
      if (event.type === 'prompt' && event.kind === 'main') observed.mainPrompts++;
      if (event.type === 'prompt' || (event.type === 'session-state' && event.wait.kind === 'top-level')) observed.ready = true;
      if (event.type === 'input-request') observed.nested = true;
    },
    onError(failure) { error = failure; },
  });
  const wait = async (predicate, message) => {
    const deadline = Date.now() + 10000;
    while (!predicate()) {
      if (error) throw error;
      assert.ok(Date.now() < deadline, message);
      await delay(20, undefined, { signal: t.signal });
    }
  };
  const waitForReady = () => wait(() => observed.ready && backend.canUseSessionCommands(handle), 'R must be ready');
  return { backend, handle, directory, observed, wait, waitForReady, startup, isProcessAlive };
}

for (const action of ['attached Close', 'detached Close', 'q()']) test(
  `idle ${action} ${action === 'q()' ? 'runs' : 'skips'} .Last`, { timeout: 30000 }, async t => {
    const { backend, handle, directory, observed, wait, waitForReady, isProcessAlive } = startShutdownSession(t);
    await waitForReady();
    const runtime = backend.getReconnectInfo(handle);
    const before = observed.mainPrompts;
    assert.ok(backend.sendSessionCommand(handle, {
      type: 'submit', code: '{ x <- 42; .Last <- function() saveRDS(x, "out.rds"); writeLines(tempdir(), "session-temp") }',
    }));
    await wait(() => observed.mainPrompts > before && fs.existsSync(path.join(directory, 'session-temp')),
      'R must return to the main prompt after defining .Last');
    const sessionTemp = fs.readFileSync(path.join(directory, 'session-temp'), 'utf8').trim();
    const output = path.join(directory, 'out.rds');
    assert.ok(fs.existsSync(sessionTemp));
    assert.equal(fs.existsSync(output), false);
    if (action === 'q()') {
      assert.ok(backend.sendSessionCommand(handle, { type: 'submit', code: 'q()' }));
      await wait(() => !isProcessAlive(runtime.pid), 'q() must exit R');
    } else if (action === 'detached Close') {
      backend.detach(handle);
      assert.ok(isProcessAlive(runtime.pid));
      await backend.closeAndWait(backend.reconnect(runtime));
    } else {
      await backend.closeAndWait(handle);
    }
    assert.equal(isProcessAlive(runtime.pid), false);
    assert.equal(fs.existsSync(output), action === 'q()', 'only normal R shutdown should run .Last');
    assert.equal(fs.existsSync(sessionTemp), false, 'R left its session directory behind');
  }
);

const maskedRead = 'suspendInterrupts({ answer <- readline("Proceed? "); writeLines(paste0("answer=", answer), "continued") })';
for (const { scenario, code, detached } of [
  { scenario: 'nested input', code: '{ readline("waiting> "); file.create("continued") }' },
  { scenario: 'masked nested input', code: maskedRead },
  { scenario: 'detached masked nested input', code: maskedRead, detached: true },
  { scenario: 'nested input with an interrupt handler',
    code: '{ tryCatch(readline("waiting> "), interrupt = function(e) NULL); file.create("continued") }' },
  { scenario: 'busy evaluation with an interrupt handler',
    code: 'tryCatch({ file.create("running"); Sys.sleep(30) }, interrupt = function(e) file.create("continued"))' },
  { scenario: 'detached busy', detached: true, code: 'suspendInterrupts({ file.create("running"); repeat Sys.sleep(0.1) })' },
  { scenario: 'startup' },
]) test(`confirmed shutdown stops R during ${scenario}`, {
  timeout: 30000,
}, async t => {
  const { backend, handle, directory, observed, wait, waitForReady, startup, isProcessAlive } = startShutdownSession(t);
  let target = handle;
  let sessionTemp;
  if (code) {
    await waitForReady();
    assert.ok(backend.sendSessionCommand(handle, {
      type: 'submit', code: `{ writeLines(tempdir(), "session-temp"); ${code} }`,
    }));
    await wait(() => observed.nested || fs.existsSync(path.join(directory, 'running')), 'R must start the expression');
    if (observed.nested) {
      sessionTemp = fs.readFileSync(path.join(directory, 'session-temp'), 'utf8').trim();
      assert.ok(fs.existsSync(sessionTemp));
    }
    // The active R expression and a separate submission are independent sources of work.
    assert.ok(backend.sendSessionCommand(handle, { type: 'submit', code: 'file.create("queued")' }));
    if (detached) {
      target = backend.reconnect(backend.getReconnectInfo(handle));
      backend.detach(handle);
    }
  }
  const closing = backend.closeAndWait(target);
  if (observed.nested && !detached) {
    assert.equal(backend.sendSessionCommand(target, { type: 'reply-input', text: 'late' }), false);
    assert.equal(backend.sendSessionCommand(target, { type: 'submit', code: 'file.create("late")' }), false);
  }
  await closing;
  assert.equal(isProcessAlive((await startup).runtime.pid), false);
  assert.equal(fs.existsSync(path.join(directory, 'continued')), false, 'R resumed the interrupted expression');
  assert.equal(fs.existsSync(path.join(directory, 'queued')), false, 'R ran a queued submission');
  assert.equal(fs.existsSync(path.join(directory, 'late')), false, 'R accepted a submission during shutdown');
  if (sessionTemp) assert.equal(fs.existsSync(sessionTemp), false, 'R left its session directory behind');
});
