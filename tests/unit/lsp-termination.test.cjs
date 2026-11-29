const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { test } = require("node:test");
const loadSource = require("../helpers/load-source.cjs");

test("Windows language-server termination runs taskkill asynchronously with a deadline", async t => {
  let finish, called = false;
  const { ConsoleLspClient } = loadSource("src/Language/consoleLspClient.ts", {
    vscode: {
      Uri: { parse: value => ({ toString: () => value }) },
      window: { createOutputChannel: () => ({ appendLine() {}, dispose() {} }) },
    },
    "vscode-languageclient/node": { LanguageClient: class {} },
    child_process: {
      execFile(command, args, options, callback) {
        called = true;
        assert.equal(command, "taskkill");
        assert.deepEqual(args, ["/pid", "123", "/T", "/F"]);
        assert.equal(options.timeout, 5000);
        assert.equal(options.shell, false);
        finish = callback;
      },
    },
  }, { "process.platform": '"win32"' });
  const client = new ConsoleLspClient({ consoleId: "termination", env: {}, extensionPath: "" });
  const child = new EventEmitter();
  Object.assign(child, { pid: 123, exitCode: null, signalCode: null });
  client.spawnedServer = child;
  t.after(() => { client.spawnedServer = undefined; return client.dispose(); });
  let ended = false;
  const stopped = client.terminateSpawnedServer().then(value => { ended = true; return value; });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(called, true);
  assert.equal(ended, false, "the host keeps processing events while taskkill is pending");
  child.exitCode = 0; child.emit("exit", 0);
  finish(null);
  assert.equal(await stopped, true);
});

test("forced termination closes its transport before allowing client shutdown or replacement", async t => {
  const { PassThrough } = require("node:stream");
  let finishKill, finishClose;
  const child = new EventEmitter();
  const stdout = new PassThrough({ destroy(error, callback) { finishClose = () => callback(error); } });
  Object.assign(child, { pid: 123, exitCode: null, signalCode: null, stdout, stdin: new PassThrough() });
  const { ConsoleLspClient } = loadSource("src/Language/consoleLspClient.ts", {
    vscode: {
      Uri: { parse: value => ({ toString: () => value }) },
      window: { createOutputChannel: () => ({ appendLine() {}, dispose() {} }) },
    },
    "vscode-languageclient/node": { LanguageClient: class {} },
    child_process: { spawn: () => child, execFile: (_command, _args, _options, callback) => { finishKill = callback; } },
  }, { "process.platform": '"win32"' });
  const client = new ConsoleLspClient({ consoleId: "transport-close", env: {}, extensionPath: "", rPath: "R" });
  t.after(() => { finishClose?.(); client.spawnedServer = undefined; return client.dispose(); });
  const opening = client.createStdioTransport([], {});
  child.emit("spawn");
  await opening;
  let terminated = false;
  const stopping = client.terminateSpawnedServer().then(value => { terminated = true; return value; });
  child.exitCode = 0;
  child.emit("exit", 0);
  finishKill(null);
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(stdout.destroyed, "a killed server's connection is closed locally");
  assert.equal(terminated, false, "process exit alone does not permit another shutdown write");
  finishClose();
  assert.equal(await stopping, true);
  assert.ok(stdout.closed);
});
