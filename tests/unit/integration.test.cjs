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
  extension = { extensionPath: "/vscode-r", packageJSON: {} };
  assert.equal(resolveVscodeRIntegrationOptions(true).kind, "sess");
  extension.packageJSON.contributes = { commands: [{ command: "r.connectToSession" }] };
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
