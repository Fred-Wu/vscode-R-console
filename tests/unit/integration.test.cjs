const assert = require("node:assert/strict");
const { test } = require("node:test");
const loadSource = require("../helpers/load-source.cjs");

test("vscode-R selects disabled or sess integration", () => {
  let extension;
  const { resolveVscodeRIntegrationOptions, sanitizeVscodeRIntegrationEnv } = loadSource("src/Runtime/VSCR/config.ts", {
    vscode: {
      extensions: { getExtension: () => extension },
      window: { showWarningMessage: () => {} },
    },
  });
  assert.equal(resolveVscodeRIntegrationOptions(false).kind, "disabled");
  assert.equal(resolveVscodeRIntegrationOptions(true).kind, "disabled");
  extension = {};
  assert.equal(resolveVscodeRIntegrationOptions(true).kind, "sess");
  const env = { PATH: "keep", R_HOME: "keep", VSCODE_INIT_R: "old", SESS_ENDPOINT: "old", SESS_DISCOVERY_FILE: "old", SESS_PIPE: "old", SESS_TOKEN: "old", SESS_PLOT_BACKEND: "jgd", R_CONSOLE_SESSION_BOOTSTRAP: "old" };
  sanitizeVscodeRIntegrationEnv(env);
  assert.deepEqual(env, { PATH: "keep", R_HOME: "keep" });
});

test("disabled integration removes inherited sess discovery settings", async () => {
  const { DisabledVscodeRIntegration } = loadSource("src/Runtime/VSCR/disabled/integration.ts");
  const host = { extensionPath: "/console", onSessionDataChanged: () => {} };
  const integration = new DisabledVscodeRIntegration(host);
  const env = { SESS_ENDPOINT: "old", SESS_DISCOVERY_FILE: "another-terminal", SESS_PLOT_BACKEND: "jgd", PATH: "keep" };
  await integration.prepareStart(env);
  assert.equal(env.SESS_ENDPOINT, undefined);
  assert.equal(env.SESS_DISCOVERY_FILE, undefined);
  assert.equal(env.SESS_PLOT_BACKEND, undefined);
  assert.equal(env.PATH, "keep");
});

test("standalone package order recovers from displacement and stops on detach", async t => {
  const { DisabledVscodeRIntegration } = loadSource("src/Runtime/VSCR/disabled/integration.ts");
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const tick = async () => {
    t.mock.timers.tick(1000);
    await new Promise(resolve => setImmediate(resolve));
  };
  const seen = [], reads = [];
  const host = {
    mode: "ready", promptReady: true, promptKind: "main", rProcess: {},
    onSessionDataChanged: data => seen.push(data.search),
    runtimeBackend: {
      inspectMemberNames: async (_session, query) => {
        reads.push(query.target);
        return reads.length === 2
          ? { status: "workspace", data: { search: ["package:splines", "package:base"], globalenv: {} } }
          : { status: "unavailable" };
      },
    },
  };
  const integration = new DisabledVscodeRIntegration(host);
  integration.handleMainPrompt();
  await tick();
  await tick();
  assert.deepEqual(seen, [["package:splines", "package:base"]]);
  integration.handleMainPrompt();
  await tick();
  integration.disposeUi();
  await tick();
  assert.deepEqual(reads, ["search-path", "search-path", "search-path"]);
});
