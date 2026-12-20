const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");
const loadSource = require("./load-source.cjs");
const { RustSidecarRuntimeBackend, getBundledRustSidecarPath } = loadSource("src/Runtime/backend/runtimeBackend.ts");
const { parseRuntimeMemberQuery } = loadSource("src/Language/completion/context/runtimeMembers.ts");

async function startInspector(t, onOutput = () => {}) {
  const root = path.resolve(__dirname, "../..");
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "r-console-member-inspection-"));
  const rHome = execFileSync(process.env.R_TEST_EXECUTABLE || "R", ["RHOME"], { encoding: "utf8" }).trim();
  const rPath = path.join(rHome, "bin", process.platform === "win32" ? "R.exe" : "R");
  const backend = new RustSidecarRuntimeBackend(getBundledRustSidecarPath(root));
  // The direct sidecar launch bypasses the normal R Console launcher, which
  // configures the dynamic loader path before starting embedded R.
  const env = { ...process.env, R_HOME: rHome };
  if (process.platform === "linux") {
    env.LD_LIBRARY_PATH = [path.join(rHome, "lib"), env.LD_LIBRARY_PATH].filter(Boolean).join(":");
  }
  const session = backend.start([rPath, "--vanilla", "--quiet"], { cwd, env });
  let mainPrompts = 0;
  let output = "";
  let failure;
  t.after(async () => {
    const pid = backend.getPid(session);
    backend.close(session);
    backend.detach(session);
    await delay(100);
    if (pid) { try { process.kill(pid, "SIGKILL"); } catch {} }
    fs.rmSync(cwd, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    fs.rmSync(path.join(os.tmpdir(), `r-console-session-${session.sessionId}.json`), { force: true });
  });
  backend.attach(session, {
    onStdout: text => { output += text; onOutput(text); },
    onStderr: text => { output += text; onOutput(text); },
    onControl: event => {
      if (event.type === "prompt" && event.kind === "main") mainPrompts++;
    },
    onError: error => { failure = error; },
  });
  const until = async (predicate, label) => {
    const deadline = Date.now() + 15000;
    while (!predicate()) {
      if (failure) throw failure;
      assert.ok(Date.now() < deadline, label + ": " + output);
      await delay(20, undefined, { signal: t.signal });
    }
  };
  // Attach replays buffered prompts before announcing the command channel.
  await until(() => mainPrompts > 0 && backend.canUseSessionCommands(session),
    "initial R prompt and authenticated command channel");
  assert.equal(backend.hasCapability(session, "member-inspection"), true,
    "supported R installations must provide native guarded binding inspection");

  const submit = async code => {
    const previous = mainPrompts;
    assert.equal(backend.sendSessionCommand(session, { type: "submit", code }), true);
    await until(() => mainPrompts > previous, "main prompt after execution");
  };
  const inspect = (expression, target = "$") => {
    const query = parseRuntimeMemberQuery(expression, target);
    return query && backend.inspectMemberNames(session, query);
  };
  return { root, cwd, rPath, env, backend, session, submit, until, inspect };
}

module.exports = { startInspector };
