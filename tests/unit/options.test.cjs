const assert = require("node:assert/strict");
const path = require("node:path");
const { test } = require("node:test");
const loadSource = require("../helpers/load-source.cjs");

function resolver(platform) {
  const files = new Set();
  const settings = {};
  const userSettings = {};
  const errors = [];
  const folder = path.resolve("test workspace");
  const pathFolder =
    platform !== "win32" && process.platform === "win32"
      ? path.relative(path.parse(folder).root, folder)
      : folder;
  let registry = "";
  const api = loadSource("src/Terminal/rTerminal/options.ts", {
    vscode: {
      workspace: {
        getConfiguration: () => ({
          get: key => settings[key],
          inspect: key => ({ globalValue: userSettings[key], workspaceValue: settings[key] }),
        }),
        workspaceFolders: [{ uri: { fsPath: folder } }],
        getWorkspaceFolder: () => ({ uri: { fsPath: folder } }),
      },
      window: {
        activeTextEditor: { document: { uri: { fsPath: path.join(folder, "file.R") } } },
        showErrorMessage: async message => { errors.push(message); },
      },
    },
    fs: {
      existsSync: file => files.has(file),
      statSync: file => ({ isFile: () => files.has(file) }),
    },
    child_process: {
      spawnSync: () => ({ stdout: registry }),
      execFile: (_file, _args, _options, callback) => callback(null, registry),
    },
  }, { "process.platform": JSON.stringify(platform), "process.env.PATH": JSON.stringify(pathFolder) });
  return { ...api, files, settings, userSettings, errors, folder, pathFolder, setRegistry: (value) => { registry = value; } };
}

test("external math requires a Windows workspace and a machine-scoped folder", () => {
  const { configuration, commands, menus } = require("../../package.json").contributes;
  const setting = configuration.properties["r.console.externalMathLibraryFolder"];
  assert.equal(setting.scope, "machine");
  assert.equal(setting.default, "");
  assert.ok(setting.tags.includes("experimental"));
  assert.match(setting.markdownDescription, /two copies.*Rblas\.dll.*Rlapack\.dll/);
  const command = "r-console.createTerminalWithExternalMath";
  const launch = commands.find(item => item.command === command);
  assert.equal(launch.title, "Create R Console with an External Math Library");
  const windowsWorkspace = "workspacePlatform == windows";
  assert.equal(launch.enablement, windowsWorkspace);
  assert.equal(menus.commandPalette.find(item => item.command === command).when, windowsWorkspace);
  const linux = resolver("linux");
  assert.equal(linux.resolveRTerminalOptions(true), undefined);
  assert.match(linux.errors[0], /Windows/);
});

test("only explicit external launches use the account's DLL pair, independent of workspace settings", async () => {
  const r = resolver("win32");
  const key = "console.externalMathLibraryFolder";
  const trusted = "C:\\Users\\R User\\OpenBLAS";
  const workspace = "C:\\project\\libs";
  r.settings.executablePath = path.join(r.folder, "bin", "R.exe");
  r.settings.sessionWatcher = false;
  r.files.add(r.settings.executablePath);
  r.files.add(r.folder);
  r.setRegistry(r.folder);
  r.settings[key] = workspace;
  for (const name of ["Rblas.dll", "Rlapack.dll"]) r.files.add(path.win32.join(workspace, name));
  for (const value of [undefined, "", "libs", "\\libs", "C:libs", "${workspaceFolder}\\libs", trusted]) {
    r.userSettings[key] = value;
    assert.equal(r.resolveRTerminalOptions(true), undefined);
    assert.match(r.errors.at(-1), /r\.console\.externalMathLibraryFolder/);
  }
  r.files.add(path.win32.join(trusted, "Rblas.dll"));
  assert.equal(r.resolveRTerminalOptions(true), undefined);
  r.files.add(path.win32.join(trusted, "Rlapack.dll"));
  const external = r.resolveRTerminalOptions(true);
  assert.equal(external.externalMathLibraryFolder, trusted);
  assert.equal(r.resolveRTerminalOptions().externalMathLibraryFolder, undefined);
  assert.equal((await r.windowsAttachmentOptions()).externalMathLibraryFolder, undefined);
  assert.ok(!Object.values(external.env).some(value => value?.includes(trusted)));
  assert.deepEqual(external.rArgs, []);
});

for (const [platform, legacyKey] of Object.entries({ linux: "rpath.linux", darwin: "rpath.mac", win32: "rpath.windows" })) {
  test(`missing R directs users to the current executable setting (${platform})`, async () => {
    const r = resolver(platform);
    r.settings[legacyKey] = "/missing/R";
    assert.equal(r.resolveRTerminalOptions(), undefined);
    if (platform === "win32") assert.equal(await r.windowsAttachmentOptions(), undefined);
    assert.equal(r.errors.length, platform === "win32" ? 2 : 1);
    for (const message of r.errors) {
      assert.match(message, /r\.executablePath/);
      assert.doesNotMatch(message, /r\.rpath/);
    }
  });

  test(`R resolution precedence and vscode-R rollback (${platform})`, () => {
    const r = resolver(platform);
    const configured = path.join(r.folder, "configured-R");
    const legacy = path.join(r.folder, "legacy-R");
    const onPath = path.join(r.pathFolder, platform === "win32" ? "R.exe" : "R");
    [configured, legacy, onPath].forEach((file) => r.files.add(file));
    r.settings.executablePath = configured;
    r.settings[legacyKey] = legacy;
    assert.equal(r.discoverRBinaryPath(), configured);
    delete r.settings.executablePath;
    assert.equal(r.discoverRBinaryPath(), legacy);
    r.files.delete(legacy);
    assert.equal(r.discoverRBinaryPath(), onPath);
    r.files.delete(onPath);
    const registryR = path.join(r.folder, "bin", "R.exe");
    r.files.add(registryR);
    r.setRegistry(`    InstallPath    REG_SZ    ${r.folder}\r\n`);
    assert.equal(r.discoverRBinaryPath(), platform === "win32" ? registryR : undefined);
    r.files.delete(registryR);
    assert.equal(r.discoverRBinaryPath(), undefined);
  });
}

test("configured paths expand workspace variables, quotes, and executable names", () => {
  const r = resolver(process.platform);
  const binary = path.join(r.folder, process.platform === "win32" ? "custom-R.exe" : "custom-R");
  r.files.add(binary);
  for (const variable of ["workspaceFolder", "fileWorkspaceFolder", "fileDirname"]) {
    r.settings.executablePath = `"\${${variable}}/${path.basename(binary)}"`;
    // Variable replacement retains the slash in the setting on Windows.
    r.files.add(`${r.folder}/${path.basename(binary)}`);
    assert.equal(r.discoverRBinaryPath(), `${r.folder}/${path.basename(binary)}`);
  }
  r.settings.executablePath = "custom-R";
  assert.equal(r.discoverRBinaryPath(), binary);
});
