import { execFile } from "child_process";
import { promisify } from "util";
import * as fs from "fs";
import * as net from "net";
import * as os from "os";
import * as path from "path";
import { readSessionCredential, readSessionConnection } from "./sessionRegistryKey";
import { encodeShutdownFrame, parseBackendFrames } from "../backend/backendProtocol";
import { authenticateBackendSocket } from "../backend/backendAuthentication";
import { getPersistedRuntimePid, isLegacyConsoleRecord, isProcessAlive, type LegacyConsoleRecord } from "./persistentSessionRegistry";

const execute = promisify(execFile);
const WINDOWS_PROCESS_LOOKUP_MS = 15_000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type LegacyProcessStatus = {
  state: "verified" | "stopped" | "replaced" | "unverified";
  pid?: number;
  reason?: string;
};

export async function inspectLegacySession(entry: LegacyConsoleRecord, nativeHelper?: string): Promise<LegacyProcessStatus> {
  const pid = getPersistedRuntimePid(entry.terminal);
  const unverified = (reason: string): LegacyProcessStatus => ({ state: "unverified", pid, reason });
  const replaced = (): LegacyProcessStatus => ({ state: "replaced", pid, reason: "The recorded PID belongs to a different process." });
  if (!isLegacyConsoleRecord(entry)) return unverified("This is not a valid session using an older protocol version.");
  if (!pid) return unverified("The saved session does not identify its process.");
  if (!isProcessAlive(pid)) return { state: "stopped", pid };
  const { sessionId, port } = entry.terminal.runtime;
  const authenticated = (entry.terminal.runtime.protocolVersion ?? 1) >= 2;
  if (!UUID.test(sessionId)) return unverified("The saved session ID is invalid.");
  if (!entry.terminal.runtime.authToken && (entry.terminal.runtime.protocolVersion ?? 1) >= 2) {
    try {
      const info = await readSessionConnection(sessionId, nativeHelper, pid);
      return info.port === port && info.protocolVersion === entry.terminal.runtime.protocolVersion
        ? { state: "verified", pid } : unverified("The runtime connection identity has changed.");
    } catch { return unverified("The runtime connection broker could not be verified."); }
  }
  const bootstrap = path.join(os.tmpdir(), `r-console-session-${sessionId}.json`);
  let operation = "Reading the backend process identity";
  try {
    let startedMs: number | undefined;
    if (process.platform === "win32") {
      operation = "Looking up the backend process with PowerShell";
      // Numeric PID only; no user-controlled path or shell text is interpolated.
      const script = `$p = Get-Process -Id ${pid} -ErrorAction Stop; ` +
        (authenticated ? `[pscustomobject]@{name=$p.ProcessName}` :
          `[pscustomobject]@{name=$p.ProcessName; startedMs=([DateTimeOffset]$p.StartTime.ToUniversalTime()).ToUnixTimeMilliseconds()}`) +
        ` | ConvertTo-Json -Compress`;
      const { stdout } = await execute("powershell.exe", ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", script], {
        windowsHide: true, signal: AbortSignal.timeout(WINDOWS_PROCESS_LOOKUP_MS), maxBuffer: 65536,
      });
      operation = "Reading the PowerShell process identity";
      const identity = JSON.parse(stdout.trim());
      if (typeof identity.name !== "string" || !identity.name.trim()) {
        return unverified("The backend process identity is incomplete.");
      }
      if (identity.name !== "R_CONSOLE_HOST") return replaced();
      if (authenticated) return { state: "verified", pid };
      if (!Number.isFinite(identity.startedMs) || identity.startedMs <= 0) return unverified("The backend process identity is incomplete.");
      startedMs = identity.startedMs;
    } else if (process.platform === "linux") {
      operation = "Reading the backend process identity from /proc";
      const executable = await fs.promises.readlink(`/proc/${pid}/exe`);
      if (!executable) return unverified("The backend executable could not be identified.");
      if (path.basename(executable.replace(/ \(deleted\)$/, "")) !== "R_CONSOLE_HOST") return replaced();
      if (authenticated) return { state: "verified", pid };
      const environment = await fs.promises.readFile(`/proc/${pid}/environ`, "utf8");
      if (!environment.split("\0").includes(`VSC_R_BACKEND_SESSION_FILE=${bootstrap}`)) {
        return unverified("The recorded PID belongs to a different process or session.");
      }
    } else if (process.platform === "darwin") {
      operation = "Reading the backend process identity with ps";
      const command = await execute("/bin/ps", ["-p", String(pid), "-o", "comm="], { timeout: 5000 });
      if (!command.stdout.trim()) return unverified("The backend executable could not be identified.");
      if (path.basename(command.stdout.trim()) !== "R_CONSOLE_HOST") return replaced();
      if (authenticated) return { state: "verified", pid };
      const environment = await execute("/bin/ps", ["eww", "-p", String(pid), "-o", "command="], { timeout: 5000, maxBuffer: 1024 * 1024 });
      const marker = `VSC_R_BACKEND_SESSION_FILE=${bootstrap}`;
      if (!(`${environment.stdout.trim()} `).includes(`${marker} `)) {
        return unverified("The recorded PID belongs to a different process or session.");
      }
    } else {
      return unverified("Process verification is unavailable on this platform.");
    }
    operation = "Reading the saved connection file";
    const info = JSON.parse(await fs.promises.readFile(bootstrap, "utf8"));
    const stat = await fs.promises.stat(bootstrap);
    if (info.pid !== pid || info.port !== port ||
        (info.protocolVersion ?? 1) !== (entry.terminal.runtime.protocolVersion ?? 1)) {
      return unverified("The session's connection file no longer matches its saved PID, port, and protocol version.");
    }
    if (startedMs !== undefined) {
      if (!Number.isFinite(stat.birthtimeMs) || stat.birthtimeMs <= 0) return unverified("The connection file's creation time is unavailable.");
      // Positive evidence of a new process using the recorded PID.
      if (startedMs > stat.birthtimeMs) return replaced();
    }
    return { state: "verified", pid };
  } catch (error) {
    if (!isProcessAlive(pid)) return { state: "stopped", pid };
    const failure = error as NodeJS.ErrnoException;
    // Report the failed operation without including connection-file contents or child output.
    const detail = failure.code === "ABORT_ERR"
      ? `timed out after ${WINDOWS_PROCESS_LOOKUP_MS / 1000} seconds`
      : `failed (${failure.code ?? failure.name})`;
    return unverified(`${operation} ${detail}. The saved session record has been kept.`);
  }
}

/** Explicit, confirmed cleanup only. Never used as an authentication fallback. */
export async function closeLegacySession(entry: LegacyConsoleRecord, nativeHelper?: string): Promise<void> {
  // Verify identity after the user chooses Close, immediately before connecting.
  const status = await inspectLegacySession(entry, nativeHelper);
  if (status.state === "stopped" || status.state === "replaced") return;
  const { port, authToken, protocolVersion = 1 } = entry.terminal.runtime;
  // A saved authenticated credential and the mutually authenticated backend
  // greeting establish session identity even if OS inspection is unavailable.
  if (status.state !== "verified" && !(isLegacyConsoleRecord(entry) && protocolVersion >= 2 && authToken)) {
    throw new Error(status.reason);
  }
  const pid = status.pid!;
  const credential = protocolVersion >= 2
    ? (authToken ? Buffer.from(authToken, "ascii") : await readSessionCredential({ sessionId: entry.terminal.runtime.sessionId, pid },
      nativeHelper))
    : undefined;
  let socket: net.Socket;
  try {
    socket = net.createConnection({ host: "127.0.0.1", port });
    if (credential) await authenticateBackendSocket(socket, credential);
  } finally { credential?.fill(0); }
  // Authentication and shutdown remain compatible across later protocol upgrades.
  // Protocol 1 alone predates authentication; never retry without credentials.
  await new Promise<void>((resolve, reject) => {
    let carry: Buffer = Buffer.alloc(0);
    let bytes = 0;
    let ready = false;
    let matchedPid = false;
    let sent = false;
    let settled = false;
    const finish = (error?: Error): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      if (error) reject(error); else resolve();
    };
    const timer = setTimeout(() => finish(new Error("The old session did not acknowledge shutdown. Its record has been kept.")), 5000);
    // Windows can reset the stream as the backend exits. After sending shutdown,
    // process exit below is the success criterion, not a clean TCP close.
    socket.on("error", (error) => finish(sent ? undefined : error));
    socket.on("close", () => finish(sent ? undefined : new Error("The old session closed before its identity could be checked.")));
    socket.on("data", (chunk: Buffer) => {
      if (sent) return;
      bytes += chunk.length;
      if (bytes > 2 * 1024 * 1024) { finish(new Error("Unexpected old-session response.")); return; }
      const parsed = parseBackendFrames(chunk, carry);
      carry = parsed.carry;
      // Protocol 1 cannot accept an authentication challenge as session traffic.
      if (parsed.error) { finish(new Error("The endpoint is not a compatible old R Console session.")); return; }
      for (const event of parsed.events) {
        if (event.type === "backend-ready") {
          if (event.protocolVersion !== protocolVersion || event.backend !== "embedded-r-host" || !event.capabilities.includes("shutdown")) {
            finish(new Error("The endpoint does not match the saved session protocol.")); return;
          }
          ready = true;
        } else if (event.type === "session-state") {
          if (event.pid !== pid) { finish(new Error("The endpoint belongs to a different process.")); return; }
          matchedPid = true;
        }
      }
      if (ready && matchedPid) {
        sent = true;
        // This is the only command sent. Use the verified connection rather
        // than killing a PID that could be reused between inspection and exit.
        socket.end(encodeShutdownFrame());
      }
    });
    socket.resume();
  });
  const deadline = Date.now() + 5000;
  while (isProcessAlive(pid)) {
    if (Date.now() >= deadline) throw new Error("The old session is still running after shutdown. Its record has been kept.");
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}
