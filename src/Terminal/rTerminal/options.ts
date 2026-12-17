import { execFile, spawnSync } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as vscode from "vscode";
import {
  resolveVscodeRIntegrationOptions,
  sanitizeVscodeRIntegrationEnv,
  type VscodeRIntegrationOptions,
} from "../../Runtime/VSCR";

export type RTerminalOptions = {
  rPath: string;
  rArgs: string[];
  externalMathLibraryFolder?: string;
  env: NodeJS.ProcessEnv;
  vscodeR: VscodeRIntegrationOptions;
  bracketedPaste: boolean;
  cwd?: string;
};

type RStartupOptions = {
  rArch: string;
  noEnviron: boolean;
  noSiteFile: boolean;
};

function getRConfig(): vscode.WorkspaceConfiguration {
  return vscode.workspace.getConfiguration("r");
}

const R_NOT_FOUND_MESSAGE = "Cannot find R. Configure r.executablePath or install R on PATH.";
const legacyRPathSetting = process.platform === "win32" ? "rpath.windows"
  : process.platform === "darwin" ? "rpath.mac" : "rpath.linux";

function getActiveFileWorkspaceFolderPath(): string | undefined {
  const active = vscode.window.activeTextEditor?.document.uri;
  return active ? vscode.workspace.getWorkspaceFolder(active)?.uri.fsPath : undefined;
}

function getWorkspaceFolderPath(): string | undefined {
  const folders = vscode.workspace.workspaceFolders;
  if (!folders || folders.length === 0) {
    return undefined;
  }
  if (folders.length === 1) {
    return folders[0].uri.fsPath;
  }
  return getActiveFileWorkspaceFolderPath() ?? folders[0].uri.fsPath;
}

function substituteVariable(
  value: string,
  token: string,
  resolveValue: () => string | undefined
): string {
  if (!value.includes(token)) {
    return value;
  }
  const resolved = resolveValue();
  return resolved ? value.replaceAll(token, resolved) : value;
}

function substituteVariables(value: string): string {
  let result = value;
  if (!result.includes("${")) {
    return result;
  }
  result = substituteVariable(result, "${userHome}", () => os.homedir());
  result = substituteVariable(result, "${workspaceFolder}", () => getWorkspaceFolderPath());
  result = substituteVariable(result, "${fileWorkspaceFolder}", () => getActiveFileWorkspaceFolderPath());
  result = substituteVariable(result, "${fileDirname}", () => {
    const activeFilePath = vscode.window.activeTextEditor?.document.uri.fsPath;
    return activeFilePath ? path.dirname(activeFilePath) : undefined;
  });
  return result;
}

function resolveConfiguredExecutablePath(configEntry: string): string | undefined {
  const configured = getRConfig().get<string>(configEntry) || "";
  if (!configured) {
    return undefined;
  }

  const resolved = substituteVariables(configured)
    .trim()
    .replace(/^"(.*)"$/, "$1")
    .replace(/^'(.*)'$/, "$1");
  if (!resolved.includes("/") && !resolved.includes("\\")) {
    return findExecutableOnPath(resolved);
  }
  return fs.existsSync(resolved) ? resolved : undefined;
}

function configuredOrPath(): string | undefined {
  return (
    resolveConfiguredExecutablePath("executablePath") ??
    resolveConfiguredExecutablePath(legacyRPathSetting) ??
    findROnPath()
  );
}

export function discoverRBinaryPath(): string | undefined {
  return configuredOrPath() ?? findRFromWindowsRegistry();
}

function findExecutableOnPath(executableName: string): string | undefined {
  const delimiter = process.platform === "win32" ? ";" : ":";
  const extension =
    process.platform === "win32" && !path.win32.extname(executableName) ? ".exe" : "";
  const pathEntries = (process.env.PATH ?? "").split(delimiter).filter((entry) => entry.length > 0);
  for (const entry of pathEntries) {
    const candidate = path.join(entry, executableName + extension);
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return undefined;
}

function findROnPath(): string | undefined {
  return findExecutableOnPath("R");
}

const R_REGISTRY_QUERY = ["query", "HKLM\\Software\\R-Core\\R", "/v", "InstallPath"];

function windowsRExecutable(stdout: string): string | undefined {
  const directory = stdout.match(/InstallPath\s+REG_\w+\s+(.+)$/im)?.[1]?.trim();
  const candidate = directory && path.join(directory, "bin", "R.exe");
  return candidate && fs.existsSync(candidate) ? candidate : undefined;
}

function findRFromWindowsRegistry(): string | undefined {
  if (process.platform !== "win32") {
    return undefined;
  }

  try {
    const result = spawnSync(
      "reg",
      R_REGISTRY_QUERY,
      { encoding: "utf8", windowsHide: true }
    );
    const stdout = typeof result.stdout === "string" ? result.stdout : "";
    return windowsRExecutable(stdout);
  } catch {
    return undefined;
  }
}

function guessRHomeFromExecutable(rPath: string): string | undefined {
  const normalized = path.resolve(rPath);
  const lower = normalized.toLowerCase();
  const marker = `${path.sep}bin${path.sep}`;
  const markerIndex = lower.lastIndexOf(marker);
  if (markerIndex <= 0) {
    return undefined;
  }
  return normalized.slice(0, markerIndex);
}

function resolveRHome(rPath: string): string | undefined {
  try {
    const result = spawnSync(rPath, ["RHOME"], {
      encoding: "utf8",
      windowsHide: true,
    });
    const stdout = typeof result.stdout === "string" ? result.stdout.trim() : "";
    if (result.status === 0 && stdout.length > 0 && fs.existsSync(stdout)) {
      return stdout;
    }
  } catch {
  }
  return guessRHomeFromExecutable(rPath);
}

function prependToPath(env: NodeJS.ProcessEnv, entries: string[]): void {
  prependPathLikeEnv(env, "PATH", entries, process.platform === "win32" ? ";" : ":");
}

function prependPathLikeEnv(
  env: NodeJS.ProcessEnv,
  key: string,
  entries: string[],
  delimiter: string = process.platform === "win32" ? ";" : ":"
): void {
  const existingEntries = (env[key] ?? process.env[key] ?? "")
    .split(delimiter)
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
  const combined: string[] = [];
  const seen = new Set<string>();

  for (const entry of [...entries, ...existingEntries]) {
    if (!entry || !fs.existsSync(entry) || seen.has(entry)) {
      continue;
    }
    seen.add(entry);
    combined.push(entry);
  }

  if (combined.length > 0) {
    env[key] = combined.join(delimiter);
  }
}

function normalizeRArch(value: string | undefined): string {
  const trimmed = (value ?? "").trim();
  if (!trimmed) {
    return "";
  }
  return trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
}

function parseRStartupOptions(rHome: string, args: string[]): RStartupOptions | undefined {
  let rArch = normalizeRArch(process.env.R_ARCH);
  let noEnviron = false;
  let noSiteFile = false;

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index].trim();
    if (!arg) {
      continue;
    }
    if (arg === "--args") {
      break;
    }
    if (arg === "--vanilla") {
      void vscode.window.showErrorMessage(
        "R Console requires its startup profile and cannot be launched with --vanilla."
      );
      return undefined;
    }
    if (arg === "--no-environ") {
      noEnviron = true;
      continue;
    }
    if (arg === "--no-site-file") {
      noSiteFile = true;
      continue;
    }
    if (arg === "--no-init-file") {
      void vscode.window.showErrorMessage(
        "R Console requires its startup profile and cannot be launched with --no-init-file."
      );
      return undefined;
    }
    if (arg === "--arch") {
      const nextArg = args[index + 1]?.trim();
      if (!nextArg || nextArg.startsWith("-")) {
        void vscode.window.showErrorMessage("R Console startup option --arch requires a value.");
        return undefined;
      }
      rArch = normalizeRArch(nextArg);
      index += 1;
      continue;
    }
    if (arg.startsWith("--arch=")) {
      const value = arg.slice("--arch=".length).trim();
      if (!value) {
        void vscode.window.showErrorMessage("R Console startup option --arch requires a value.");
        return undefined;
      }
      rArch = normalizeRArch(value);
    }
  }

  if (rArch) {
    const archEtcDir = path.join(rHome, `etc${rArch}`);
    if (!fs.existsSync(archEtcDir)) {
      void vscode.window.showErrorMessage(
        `R Console cannot use sub-architecture ${rArch}. Directory not found: ${archEtcDir}`
      );
      return undefined;
    }
  }

  return {
    rArch,
    noEnviron,
    noSiteFile,
  };
}

function applyRStartupEnvOverrides(env: NodeJS.ProcessEnv, startup: RStartupOptions): void {
  env.R_ARCH = startup.rArch;
  if (startup.noEnviron) {
    env.R_ENVIRON = "";
    env.R_ENVIRON_USER = "";
  }
  if (startup.noSiteFile) {
    env.R_PROFILE = "";
  }
}

function parseNullSeparatedEnv(text: string): NodeJS.ProcessEnv {
  const result: NodeJS.ProcessEnv = {};
  for (const entry of text.split("\0")) {
    if (!entry) {
      continue;
    }
    const separator = entry.indexOf("=");
    if (separator <= 0) {
      continue;
    }
    const key = entry.slice(0, separator);
    result[key] = entry.slice(separator + 1);
  }
  return result;
}

function normalizeEnvDirectory(value: string | undefined): string | undefined {
  const trimmed = (value ?? "")
    .trim()
    .replace(/^"(.*)"$/, "$1")
    .replace(/^'(.*)'$/, "$1");
  if (!trimmed) {
    return undefined;
  }
  return path.resolve(trimmed);
}

function sanitizeWindowsRToolchainEnv(env: NodeJS.ProcessEnv): void {
  if (process.platform !== "win32") {
    return;
  }

  // Let modern Windows R discover its own toolchain unless the caller has
  // provided valid overrides. Stale inherited variables like `RTOOLS45_HOME`
  // can point the embedded session at an uninstalled toolchain even when PATH
  // already resolves the correct `make` / `gcc`.
  for (const key of Object.keys(env)) {
    if (!/^RTOOLS\d+_HOME$/i.test(key)) {
      continue;
    }
    const directory = normalizeEnvDirectory(env[key]);
    if (!directory || fs.existsSync(directory)) {
      continue;
    }
    delete env[key];
  }

  for (const key of ["R_TOOLS_SOFT", "LOCAL_SOFT", "R_CUSTOM_TOOLS_SOFT"]) {
    const directory = normalizeEnvDirectory(env[key]);
    if (!directory || fs.existsSync(directory)) {
      continue;
    }
    delete env[key];
  }
}

function sourceRLauncherLibraryEnv(
  env: NodeJS.ProcessEnv,
  rHome: string,
  rArch: string
): boolean {
  if (process.platform === "win32") {
    return false;
  }

  const ldpathsPath = path.join(rHome, `etc${rArch}`, "ldpaths");
  if (!fs.existsSync(ldpathsPath)) {
    return false;
  }

  const shell = process.env.SHELL && fs.existsSync(process.env.SHELL) ? process.env.SHELL : "/bin/sh";
  try {
    const result = spawnSync(shell, ["-c", '. "$1" >/dev/null 2>&1; env -0', "r-console", ldpathsPath], {
      encoding: "utf8",
      env: {
        ...env,
        R_HOME: rHome,
        R_ARCH: rArch,
      },
      windowsHide: true,
    });
    if (result.status !== 0 || typeof result.stdout !== "string") {
      return false;
    }

    const sourcedEnv = parseNullSeparatedEnv(result.stdout);
    const loaderKey = process.platform === "darwin" ? "DYLD_FALLBACK_LIBRARY_PATH" : "LD_LIBRARY_PATH";
    for (const key of ["JAVA_HOME", "R_JAVA_LD_LIBRARY_PATH", "R_LD_LIBRARY_PATH", loaderKey]) {
      const value = sourcedEnv[key];
      if (typeof value === "string") {
        env[key] = value;
      }
    }
    return true;
  } catch {
    return false;
  }
}

function configureRDynamicLibraryEnvFallback(env: NodeJS.ProcessEnv, rHome: string): void {
  const loaderPathDelimiter = ":";
  const rLibDir = path.join(rHome, "lib");
  const javaHome =
    env.JAVA_HOME ||
    process.env.JAVA_HOME ||
    (process.platform === "darwin"
      ? "/Library/Java/JavaVirtualMachines/jdk-11.0.18+10/Contents/Home"
      : undefined);
  const rJavaLdLibraryPath =
    env.R_JAVA_LD_LIBRARY_PATH ||
    process.env.R_JAVA_LD_LIBRARY_PATH ||
    (javaHome ? path.join(javaHome, "lib", "server") : undefined);
  const rLdEntries = [rLibDir];

  if (javaHome && fs.existsSync(javaHome)) {
    env.JAVA_HOME = env.JAVA_HOME || javaHome;
  }
  if (rJavaLdLibraryPath && fs.existsSync(rJavaLdLibraryPath)) {
    env.R_JAVA_LD_LIBRARY_PATH = env.R_JAVA_LD_LIBRARY_PATH || rJavaLdLibraryPath;
    rLdEntries.push(rJavaLdLibraryPath);
  }

  prependPathLikeEnv(env, "R_LD_LIBRARY_PATH", rLdEntries, loaderPathDelimiter);
  prependPathLikeEnv(
    env,
    process.platform === "darwin" ? "DYLD_FALLBACK_LIBRARY_PATH" : "LD_LIBRARY_PATH",
    rLdEntries,
    loaderPathDelimiter
  );
}

function resolveRBlasPath(rHome: string): string | undefined {
  if (process.platform !== "darwin") {
    return undefined;
  }

  const libRPath = path.join(rHome, "lib", "libR.dylib");
  if (fs.existsSync(libRPath)) {
    try {
      const result = spawnSync("otool", ["-L", libRPath], {
        encoding: "utf8",
        windowsHide: true,
      });
      if (result.status === 0 && typeof result.stdout === "string") {
        for (const line of result.stdout.split(/\r?\n/).slice(1)) {
          const candidate = line.trim().split(/\s+\(/, 1)[0];
          if (candidate.includes("libRblas") && fs.existsSync(candidate)) {
            return candidate;
          }
        }
      }
    } catch {
    }
  }

  const fallback = path.join(rHome, "lib", "libRblas.dylib");
  return fs.existsSync(fallback) ? fallback : undefined;
}

function configureRBlasInjection(env: NodeJS.ProcessEnv, rHome: string): void {
  const blasPath = resolveRBlasPath(rHome);
  if (!blasPath) {
    return;
  }
  prependPathLikeEnv(env, "DYLD_INSERT_LIBRARIES", [blasPath], ":");
  env.R_DYLD_INSERT_LIBRARIES = env.R_DYLD_INSERT_LIBRARIES || blasPath;
}

function configureRRuntimeEnv(
  env: NodeJS.ProcessEnv,
  rHome: string,
  startup: RStartupOptions
): void {
  // Keep the embedded host anchored to the same installation as the selected R executable.
  // An ambient `R_HOME` from the outer environment must not redirect the
  // sidecar to a different shared-library tree.
  env.R_HOME = rHome;
  env.R_SHARE_DIR = env.R_SHARE_DIR || path.join(rHome, "share");
  env.R_INCLUDE_DIR = env.R_INCLUDE_DIR || path.join(rHome, "include");
  env.R_DOC_DIR = env.R_DOC_DIR || path.join(rHome, "doc");
  applyRStartupEnvOverrides(env, startup);
  if (!sourceRLauncherLibraryEnv(env, rHome, startup.rArch)) {
    configureRDynamicLibraryEnvFallback(env, rHome);
  }
  configureRBlasInjection(env, rHome);

  const pathEntries =
    process.platform === "win32"
      ? [
          path.join(rHome, "bin", "x64"),
          path.join(rHome, "bin", "arm64"),
          path.join(rHome, "bin"),
        ]
      : [path.join(rHome, "bin")];
  prependToPath(env, pathEntries);
}

function resolveRBinaryPath(): string | undefined {
  const rPath = discoverRBinaryPath();
  if (rPath) {
    return rPath;
  }

  void vscode.window.showErrorMessage(R_NOT_FOUND_MESSAGE);
  return undefined;
}

function sanitizeRArgs(): string[] {
  const config = getRConfig();
  const configuredArgs = config.get<string[]>("consoleArgs") ?? config.get<string[]>("rterm.option") ?? [];
  const args: string[] = [];

  for (let index = 0; index < configuredArgs.length; index += 1) {
    const arg = substituteVariables(configuredArgs[index]).trim();
    if (!arg) {
      continue;
    }

    const normalized = arg.toLowerCase();
    if (
      normalized === "--ess" ||
      normalized === "--interactive" ||
      normalized === "--r-binary" ||
      normalized === "--profile"
    ) {
      if (normalized === "--r-binary" || normalized === "--profile") {
        index += 1;
      }
      continue;
    }
    if (
      normalized.startsWith("--r-binary=") ||
      normalized.startsWith("--profile=")
    ) {
      continue;
    }

    args.push(arg);
  }

  return args;
}

function buildRuntimeEnv(
  rPath: string,
  rHome: string | undefined,
  startup: RStartupOptions
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    // Embedded R is not attached to a real tty, so advertise ANSI and
    // dynamic redraw support through the env-based cli/crayon knobs.
    COLORTERM: "truecolor",
    TERM: "xterm-256color",
    R_CLI_NUM_COLORS: "256",
    R_CLI_DYNAMIC: "true",
    R_PROFILE_USER_OLD: process.env.R_PROFILE_USER ?? "",
  };
  sanitizeWindowsRToolchainEnv(env);

  if (rHome) {
    configureRRuntimeEnv(env, rHome, startup);
  }

  sanitizeVscodeRIntegrationEnv(env);

  env.VSC_R_EXECUTABLE = rPath;
  return env;
}

function probe(executable: string, args: string[]): Promise<string> {
  return new Promise(resolve => execFile(executable, args,
    { windowsHide: true, timeout: 5000, maxBuffer: 65536, encoding: "utf8" },
    (error, stdout) => resolve(error ? "" : stdout.trim())));
}

export async function windowsAttachmentOptions(): Promise<RTerminalOptions | undefined> {
  const rPath = configuredOrPath() ?? windowsRExecutable(await probe("reg", R_REGISTRY_QUERY));
  if (!rPath) {
    void vscode.window.showErrorMessage(R_NOT_FOUND_MESSAGE);
    return;
  }
  const home = await probe(rPath, ["RHOME"]);
  return terminalOptions(rPath, home && fs.existsSync(home) ? home : guessRHomeFromExecutable(rPath));
}

function resolveExternalMathLibraryFolder(): string | undefined {
  if (process.platform !== "win32") {
    void vscode.window.showErrorMessage("Loading an external math library requires a Windows R Console host.");
    return;
  }

  // Only the account's machine setting may select native code. Never expand workspace variables.
  const key = "console.externalMathLibraryFolder";
  const configured = getRConfig().inspect<string>(key)?.globalValue;
  const folder = typeof configured === "string" ? configured.trim() : "";
  if (/^[a-z]:[\\/]/i.test(folder) && !folder.includes("${")) {
    try {
      if (["Rblas.dll", "Rlapack.dll"].every(name => fs.statSync(path.win32.join(folder, name)).isFile())) {
        return path.win32.normalize(folder);
      }
    } catch {
      // A missing or inaccessible DLL prevents this launch.
    }
  }
  void vscode.window.showErrorMessage(
    `Set r.${key} in User settings to the absolute path of a trusted folder containing two copies of your math library DLL named Rblas.dll and Rlapack.dll.`,
    "Open Settings"
  ).then(choice => {
    if (choice) void vscode.commands.executeCommand("workbench.action.openSettings", `r.${key}`);
  });
  return;
}

export function resolveRTerminalOptions(externalMath = false): RTerminalOptions | undefined {
  const folder = externalMath ? resolveExternalMathLibraryFolder() : undefined;
  if (externalMath && !folder) return;
  const rPath = resolveRBinaryPath();
  const options = rPath && terminalOptions(rPath, resolveRHome(rPath));
  if (!options) return;
  if (folder) options.externalMathLibraryFolder = folder;
  return options;
}

function terminalOptions(rPath: string, rHome: string | undefined): RTerminalOptions | undefined {
  const config = getRConfig();
  const sessionWatcherConfigured = config.get<boolean>("sessionWatcher") !== false;
  const bracketedPaste = config.get<boolean>("bracketedPaste") !== false;

  if (!rHome) {
    void vscode.window.showErrorMessage(`Cannot determine R_HOME from ${rPath}.`);
    return undefined;
  }

  const rArgs = sanitizeRArgs();
  const startup = parseRStartupOptions(rHome, rArgs);
  if (!startup) {
    return undefined;
  }

  const sessionIntegration = resolveVscodeRIntegrationOptions(sessionWatcherConfigured);
  const env = buildRuntimeEnv(rPath, rHome, startup);

  return {
    rPath,
    rArgs,
    env,
    vscodeR: sessionIntegration,
    bracketedPaste,
    cwd: getWorkspaceFolderPath(),
  };
}
