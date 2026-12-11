import { spawn, execFile, type ChildProcess, type SpawnOptions } from "child_process";
import * as path from "path";
import { AsyncLocalStorage } from "async_hooks";

export const MAX_CONNECTION_ATTEMPTS = 3;
export const RECONNECT_RETRY_MS = 100;
export const WINDOWS_BROKER_BUDGET_MS = 15_000;

export type SessionOperation = "runtime" | "discovery" | "key" | "registration" | "attachment" | "read" | "save" | "cleanup";
export type SessionFailureStage = "launch" | "helper" | "timeout" | "transport" | "file" | "invalid" | "changed";

// Error messages, paths and helper output may contain credentials or replay data.
// Only these known OS codes are suitable for a notification.
const safeCodes = new Set(["EACCES", "EPERM", "ENOENT", "ENOEXEC", "EBUSY", "EAGAIN", "EWOULDBLOCK",
  "ETXTBSY", "ENOSPC", "EROFS", "EIO", "EMFILE", "ENFILE", "EINVAL", "ECONNREFUSED", "ECONNRESET", "EPIPE", "ETIMEDOUT"]);
export function sessionErrorCode(error: unknown): string | undefined {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return typeof code === "string" && safeCodes.has(code) ? code : undefined;
}

const purposes: Record<SessionOperation, string> = {
  runtime: "start R", discovery: "check for persistent sessions",
  key: "retrieve a session key", registration: "register a persistent session", read: "read saved session data",
  save: "save session data", cleanup: "remove saved session data", attachment: "secure the session attachment pipe",
};

export class SessionFailure extends Error {
  reported = false;
  constructor(readonly operation: SessionOperation, readonly stage: SessionFailureStage,
    readonly code?: string, readonly exitCode?: number) {
    const suffix = code && safeCodes.has(code) ? ` (${code})` : "";
    const detail = stage === "launch" ? `R_CONSOLE_HOST could not be launched to ${purposes[operation]}${suffix}.`
      : stage === "timeout" ? `R_CONSOLE_HOST timed out while attempting to ${purposes[operation]}.`
      : stage === "helper" ? `R_CONSOLE_HOST could not ${purposes[operation]}${suffix}${exitCode !== undefined ? ` (exit code ${exitCode})` : ""}.`
      : stage === "transport" ? `R Console could not communicate with the session broker to ${purposes[operation]}${suffix}.`
      : stage === "changed" ? "The saved session registry changed in another writer."
      : stage === "invalid" ? `R Console could not ${purposes[operation]} because the data was invalid or exceeded its limits.`
      : `R Console could not ${purposes[operation]}${suffix}.`;
    super(detail);
    this.name = "SessionFailure";
  }
  get temporary(): boolean { return this.stage !== "launch" && ["EBUSY", "EAGAIN", "EWOULDBLOCK"].includes(this.code ?? ""); }
  get runtimeRetryable(): boolean {
    return ["discovery", "key", "registration"].includes(this.operation) &&
      (this.stage === "timeout" || (this.stage === "helper" && this.temporary) ||
        (this.stage === "transport" && ["ENOENT", "ECONNREFUSED", "ECONNRESET", "EPIPE", "EBUSY", "EAGAIN", "ETIMEDOUT"].includes(this.code ?? "")));
  }
  report(onError: (message: string) => void, retrying = false, prefix = ""): void {
    if (this.reported) return;
    this.reported = true;
    try { onError(prefix + this.message + (retrying ? " Retry at the next eligible lifecycle event or in Manage Persistent Sessions."
      : " Automatic retries are paused. Use Retry in Manage Persistent Sessions.")); }
    catch { /* Reporting must not interrupt session operations. */ }
  }
}

export function sessionFailure(error: unknown, operation: SessionOperation, stage: SessionFailureStage = "file"): SessionFailure {
  return error instanceof SessionFailure ? error : new SessionFailure(operation, stage, sessionErrorCode(error));
}

type LaunchPause = { failure: SessionFailure };
const pausedLaunches = new Map<string, LaunchPause>();
const pendingLaunches = new Map<string, Promise<void>>();
const launchRetry = new AsyncLocalStorage<{ executable: string; pause: LaunchPause | undefined }>();
function executableKey(file: string): string {
  const resolved = path.resolve(file);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}
export function nativeHostLaunchFailure(file: string): SessionFailure | undefined {
  return pausedLaunches.get(executableKey(file))?.failure;
}
export function nativeHostLaunchPaused(file: string): boolean {
  const pause = pausedLaunches.get(executableKey(file));
  const request = launchRetry.getStore();
  return !!pause && (request?.executable !== executableKey(file) || request.pause !== pause);
}
/** Only work belonging to this explicit action may probe the paused executable. */
export function retryNativeHost<T>(file: string, action: () => T): T {
  const executable = executableKey(file);
  return launchRetry.run({ executable, pause: pausedLaunches.get(executable) }, action);
}

/** Retain the current explicit action when work is deferred to a later UI/runtime event. */
export function captureNativeHostRetry(): <T>(action: () => T) => T {
  const request = launchRetry.getStore();
  return action => request ? launchRetry.run(request, action) : action();
}

/** Serialize process creation only; helpers run concurrently after the spawn event. */
export async function withNativeHostLaunch<T>(file: string, action: () => T): Promise<Awaited<T>> {
  const key = executableKey(file);
  while (pendingLaunches.has(key)) await pendingLaunches.get(key);
  return await action();
}

function trackLaunch(file: string): () => void {
  const key = executableKey(file);
  let finish!: () => void;
  const pending = new Promise<void>(resolve => { finish = resolve; });
  pendingLaunches.set(key, pending);
  return () => {
    if (pendingLaunches.get(key) === pending) pendingLaunches.delete(key);
    finish();
  };
}

function beginLaunch(file: string): LaunchPause | undefined {
  const pause = pausedLaunches.get(executableKey(file));
  if (!pause) return;
  if (nativeHostLaunchPaused(file)) throw pause.failure;
  return pause;
}
function launchSucceeded(file: string, probe: LaunchPause | undefined): void {
  if (pausedLaunches.get(executableKey(file)) === probe) pausedLaunches.delete(executableKey(file));
}
function launchFailed(file: string, operation: SessionOperation, error: unknown): SessionFailure {
  const failure = new SessionFailure(operation, "launch", sessionErrorCode(error));
  pausedLaunches.set(executableKey(file), { failure });
  return failure;
}

export function spawnNativeHost(file: string, args: string[], options: SpawnOptions, operation: SessionOperation): ChildProcess {
  const probe = beginLaunch(file);
  const finished = trackLaunch(file);
  let child: ChildProcess;
  try { child = spawn(file, args, options); }
  catch (error) { const failure = launchFailed(file, operation, error); finished(); throw failure; }
  let spawned = false;
  child.once("spawn", () => { spawned = true; launchSucceeded(file, probe); finished(); });
  child.once("error", error => { if (!spawned) { launchFailed(file, operation, error); finished(); } });
  return child;
}

/** Windows broker operations retain bounded output, anonymous pipes and no shell. */
export function execNativeHost(file: string, args: string[], operation: SessionOperation,
  maxBuffer: number, classify?: (stderr: Buffer, operation: SessionOperation) => Error | undefined, deadline?: number): Promise<Buffer> {
  return withNativeHostLaunch(file, () => new Promise<Buffer>((resolve, reject) => {
    const timeout = deadline === undefined ? 3500 : Math.min(3500, deadline - Date.now());
    if (timeout <= 0) throw new SessionFailure(operation, "timeout");
    const probe = beginLaunch(file);
    const finished = trackLaunch(file);
    let spawned = false;
    let launchError: SessionFailure | undefined;
    let child: ChildProcess;
    try {
      child = execFile(file, args, { encoding: "buffer", timeout, maxBuffer, windowsHide: true }, (error, stdout, stderr) => {
        const classified = error && spawned ? classify?.(stderr, operation) : undefined;
        stderr.fill(0);
        if (!error) { resolve(stdout); return; }
        stdout.fill(0);
        const failure = !spawned ? launchError ??= launchFailed(file, operation, error)
          : new SessionFailure(operation, error.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" ? "invalid" : error.killed ? "timeout" : "helper", sessionErrorCode(error),
            typeof error.code === "number" ? error.code : undefined);
        if (!spawned) finished();
        reject(classified ?? failure);
      });
    } catch (error) { reject(launchFailed(file, operation, error)); finished(); return; }
    child.once("spawn", () => { spawned = true; launchSucceeded(file, probe); finished(); });
    child.once("error", error => { if (!spawned) { launchError ??= launchFailed(file, operation, error); finished(); } });
    child.stdin?.on("error", () => {});
  }));
}

/** Only confirmed temporary contention permits five retries, five seconds apart. */
export class SessionRetryState {
  failure: SessionFailure | undefined;
  private retries = 0;
  private nextAttempt = 0;
  get retryable(): boolean { return !!this.failure?.temporary && this.retries < 5; }
  get allowed(): boolean { return !this.failure || (this.retryable && Date.now() >= this.nextAttempt); }
  fail(error: unknown, operation: SessionOperation): SessionFailure {
    let failure = sessionFailure(error, operation);
    if (this.failure?.message === failure.message) failure = this.failure;
    if (this.failure) this.retries++;
    this.failure = failure;
    this.nextAttempt = Date.now() + 5000;
    return failure;
  }
  retry(): void { this.failure = undefined; this.retries = 0; this.nextAttempt = 0; }
}
