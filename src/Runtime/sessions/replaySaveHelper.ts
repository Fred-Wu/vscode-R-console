import type { ChildProcess } from "child_process";
import { classifyBrokerFailure, isSessionRegistryIdentity, type SessionRegistryIdentity } from "./sessionRegistryKey";
import { nativeHostLaunchFailure, sessionFailure, SessionFailure, spawnNativeHost, withNativeHostLaunch } from "./sessionFailure";

const MAX_KEY_REPLY = 4096;
const KEY_TIMEOUT_MS = 3500;

/** One Windows helper retrieves keys, then becomes the existing lock/commit helper.
 * Its anonymous stdio pipes never carry credentials in arguments or diagnostics. */
export class ReplaySaveHelper {
  private child: ChildProcess | undefined;
  private failure: Error | undefined;
  private closed = false;
  private queue: Promise<unknown> = Promise.resolve();
  constructor(private readonly executable: string, private readonly lockPath: string,
    private readonly deadline: number) {}

  private async start(): Promise<ChildProcess> {
    if (this.failure) throw this.failure;
    if (this.closed || Date.now() >= this.deadline) throw new SessionFailure("key", "timeout");
    if (this.child) return this.child;
    return withNativeHostLaunch(this.executable, () => {
      if (this.failure) throw this.failure;
      if (this.closed || Date.now() >= this.deadline) throw new SessionFailure("key", "timeout");
      const child = spawnNativeHost(this.executable, ["--save-session-registry", this.lockPath],
        { stdio: ["pipe", "pipe", "ignore"], shell: false, windowsHide: true }, "key");
      this.child = child;
      child.on("error", error => { this.failure ??= nativeHostLaunchFailure(this.executable) ?? sessionFailure(error, "key", "helper"); });
      child.once("close", () => { this.failure ??= new SessionFailure("key", "helper"); });
      child.stdin!.on("error", () => {});
      child.stdout!.on("error", error => { this.failure ??= sessionFailure(error, "key", "helper"); });
      return child;
    });
  }

  readKey(identity: SessionRegistryIdentity): Promise<Buffer> {
    if (!isSessionRegistryIdentity(identity)) return Promise.reject(new SessionFailure("key", "invalid"));
    const pending = this.queue.then(async () => {
      const child = await this.start();
      const request = Buffer.alloc(41);
      request[0] = 0x4b; // K, followed by UUID and uint32 PID.
      request.write(identity.sessionId, 1, 36, "ascii");
      request.writeUInt32LE(identity.pid, 37);
      const response = await this.exchange(child, request);
      try {
        if (response[0] === 0 && response.length === 33) return Buffer.from(response.subarray(1));
        if (response[0] === 1) throw classifyBrokerFailure(response.subarray(1), "key") ?? new SessionFailure("key", "helper");
        const failure = new SessionFailure("key", "invalid");
        this.abort(failure);
        throw failure;
      } finally { response.fill(0); }
    });
    this.queue = pending.catch(() => {});
    return pending;
  }

  private exchange(child: ChildProcess, request: Buffer): Promise<Buffer> {
    return new Promise((resolve, reject) => {
      const stdout = child.stdout!, stdin = child.stdin!;
      let data: Buffer = Buffer.alloc(0), settled = false;
      const finish = (error?: Error, response?: Buffer): void => {
        if (settled) { response?.fill(0); return; }
        settled = true;
        clearTimeout(timer);
        stdout.pause();
        stdout.off("data", onData);
        stdout.off("error", onError);
        stdin.off("error", onError);
        child.off("error", onError);
        child.off("close", onClose);
        data.fill(0);
        if (error) { this.abort(error); reject(error); } else resolve(response!);
      };
      const onError = (error: Error) => finish(this.failure ?? nativeHostLaunchFailure(this.executable) ?? sessionFailure(error, "key", "helper"));
      const onClose = () => finish(this.failure ?? new SessionFailure("key", "helper"));
      const onData = (chunk: Buffer) => {
        if (data.length + chunk.length > 4 + MAX_KEY_REPLY) {
          chunk.fill(0); finish(new SessionFailure("key", "invalid")); return;
        }
        const next = Buffer.concat([data, chunk]);
        data.fill(0); chunk.fill(0); data = next;
        if (data.length < 4) return;
        const length = data.readUInt32LE(0);
        if (length < 1 || length > MAX_KEY_REPLY || data.length > length + 4) {
          finish(new SessionFailure("key", "invalid")); return;
        }
        if (data.length === length + 4) finish(undefined, Buffer.from(data.subarray(4)));
      };
      const timer = setTimeout(() => finish(new SessionFailure("key", "timeout")),
        Math.max(1, Math.min(KEY_TIMEOUT_MS, this.deadline - Date.now())));
      stdout.on("data", onData);
      stdout.once("error", onError);
      stdin.once("error", onError);
      child.once("error", onError);
      child.once("close", onClose);
      stdout.resume();
      stdin.write(request, error => { if (error) onError(error); });
    });
  }

  /** The caller installs the existing lock protocol listeners before sending L. */
  async forLock(): Promise<ChildProcess> {
    await this.queue;
    return this.start();
  }

  private abort(error: Error): void {
    this.failure ??= error;
    this.dispose();
  }

  dispose(): void {
    this.closed = true;
    const child = this.child;
    if (child && child.exitCode === null && child.signalCode === null) child.kill();
  }
}
