import { spawn, execFile, type ChildProcess, type SpawnOptions } from "child_process";
import * as path from "path";

export type SessionOperation = "runtime" | "lock" | "discovery" | "key" | "registration" | "attachment" | "read" | "save" | "cleanup";
export type SessionFailureStage = "launch" | "helper" | "timeout" | "file" | "invalid" | "changed";

// Error messages, paths and helper output may contain credentials or replay data.
// Only these known OS codes are suitable for a notification.
const safeCodes = new Set(["EACCES", "EPERM", "ENOENT", "ENOEXEC", "EBUSY", "EAGAIN", "EWOULDBLOCK",
  "ETXTBSY", "ENOSPC", "EROFS", "EIO", "EMFILE", "ENFILE", "EINVAL", "ECONNREFUSED", "EPIPE", "ETIMEDOUT"]);
export function sessionErrorCode(error: unknown): string | undefined {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return typeof code === "string" && safeCodes.has(code) ? code : undefined;
}

const purposes: Record<SessionOperation, string> = {
  runtime: "start R", lock: "lock the session registry", discovery: "check for persistent sessions",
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
      : stage === "changed" ? "The saved session registry changed in another writer."
      : stage === "invalid" ? `R Console could not ${purposes[operation]} because the data was invalid or exceeded its limits.`
      : `R Console could not ${purposes[operation]}${suffix}.`;
    super(detail);
    this.name = "SessionFailure";
  }
  get temporary(): boolean { return this.stage !== "launch" && ["EBUSY", "EAGAIN", "EWOULDBLOCK"].includes(this.code ?? ""); }
  report(onError: (message: string) => void, retrying = false, prefix = ""): void {
    if (this.reported) return;
    this.reported = true;
    try { onError(prefix + this.message + (retrying ? " Cleanup will be retried automatically."
      : " Automatic retries are paused. Use Retry in Manage Persistent Sessions.")); }
    catch { /* Reporting must not interrupt session operations. */ }
  }
}

export function sessionFailure(error: unknown, operation: SessionOperation, stage: SessionFailureStage = "file"): SessionFailure {
  return error instanceof SessionFailure ? error : new SessionFailure(operation, stage, sessionErrorCode(error));
}

type LaunchPause = { failure: SessionFailure; retry: boolean; attempting: boolean };
const pausedLaunches = new Map<string, LaunchPause>();
function executableKey(file: string): string {
  const resolved = path.resolve(file);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}
export function nativeHostLaunchFailure(file: string): SessionFailure | undefined {
  return pausedLaunches.get(executableKey(file))?.failure;
}
export function nativeHostLaunchPaused(file: string): boolean {
  const pause = pausedLaunches.get(executableKey(file));
  return !!pause && (!pause.retry || pause.attempting);
}
/** Grants one probe; timer ticks and management refreshes never call this. */
export function retryNativeHost(file: string): void {
  const pause = pausedLaunches.get(executableKey(file));
  if (pause && !pause.attempting) pause.retry = true;
}

function beginLaunch(file: string): LaunchPause | undefined {
  const pause = pausedLaunches.get(executableKey(file));
  if (!pause) return;
  if (!pause.retry || pause.attempting) throw pause.failure;
  pause.retry = false;
  pause.attempting = true;
  return pause;
}
function launchSucceeded(file: string, probe: LaunchPause | undefined): void {
  if (pausedLaunches.get(executableKey(file)) === probe) pausedLaunches.delete(executableKey(file));
}
function launchFailed(file: string, operation: SessionOperation, error: unknown): SessionFailure {
  const failure = new SessionFailure(operation, "launch", sessionErrorCode(error));
  pausedLaunches.set(executableKey(file), { failure, retry: false, attempting: false });
  return failure;
}

export function spawnNativeHost(file: string, args: string[], options: SpawnOptions, operation: SessionOperation): ChildProcess {
  const probe = beginLaunch(file);
  let child: ChildProcess;
  try { child = spawn(file, args, options); }
  catch (error) { throw launchFailed(file, operation, error); }
  let spawned = false;
  child.once("spawn", () => { spawned = true; launchSucceeded(file, probe); });
  child.once("error", error => { if (!spawned) launchFailed(file, operation, error); });
  return child;
}

/** Windows broker operations retain bounded output, anonymous pipes and no shell. */
export function execNativeHost(file: string, args: string[], operation: SessionOperation,
  maxBuffer: number, input?: Buffer, classify?: (stderr: Buffer) => Error | undefined): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const probe = beginLaunch(file);
    let spawned = false;
    let launchError: SessionFailure | undefined;
    let child: ChildProcess;
    try {
      child = execFile(file, args, { encoding: "buffer", timeout: 3500, maxBuffer, windowsHide: true }, (error, stdout, stderr) => {
        const classified = error && spawned ? classify?.(stderr) : undefined;
        stderr.fill(0);
        if (!error) { resolve(stdout); return; }
        stdout.fill(0);
        const failure = !spawned ? launchError ??= launchFailed(file, operation, error)
          : new SessionFailure(operation, error.killed ? "timeout" : "helper", sessionErrorCode(error),
            typeof error.code === "number" ? error.code : undefined);
        reject(classified ?? failure);
      });
    } catch (error) { reject(launchFailed(file, operation, error)); return; }
    child.once("spawn", () => { spawned = true; launchSucceeded(file, probe); });
    child.once("error", error => { if (!spawned) launchError ??= launchFailed(file, operation, error); });
    child.stdin?.on("error", () => {});
    if (input) child.stdin?.end(input);
  });
}

/** Only confirmed temporary contention permits five retries, five seconds apart. */
export class SessionRetryState {
  failure: SessionFailure | undefined;
  private retries = 0;
  private nextAttempt = 0;
  get retryable(): boolean { return !!this.failure?.temporary && this.retries < 5; }
  get allowed(): boolean { return !this.failure || (this.retryable && Date.now() >= this.nextAttempt); }
  fail(error: unknown, operation: SessionOperation, explicit = false): SessionFailure {
    let failure = sessionFailure(error, operation);
    if (this.failure?.message === failure.message) failure = this.failure;
    if (this.failure) this.retries++;
    this.failure = failure;
    this.nextAttempt = Date.now() + 5000;
    if (explicit) this.retries = 5;
    return failure;
  }
  retry(): void { this.failure = undefined; this.retries = 0; this.nextAttempt = 0; }
}
