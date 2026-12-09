import type { ChildProcess } from "child_process";
import { classifyBrokerFailure, isSessionRegistryIdentity, type SessionRegistryIdentity } from "./sessionRegistryKey";
import { nativeHostLaunchFailure, sessionFailure, SessionFailure, spawnNativeHost, withNativeHostLaunch } from "./sessionFailure";

const MAX_KEY_REPLY = 4096;
const MAX_KEYS = 256;
const REPLY_RESERVE_MS = 200;

/** One Windows helper reads a bounded batch of verified keys, then owns the
 * existing lock/commit transaction. The batch's deadline is independent of
 * the helper's lifetime so unavailable brokers cannot prevent partial saves. */
export class ReplaySaveHelper {
  private child: ChildProcess | undefined;
  private failure: Error | undefined;
  private closed = false;
  private batchRequested = false;
  constructor(private readonly executable: string, private readonly lockPath: string,
    private readonly deadline: number) {}

  private async start(deadline = this.deadline): Promise<ChildProcess> {
    if (this.failure) throw this.failure;
    if (this.closed || Date.now() >= deadline) throw new SessionFailure("key", "timeout");
    if (this.child) return this.child;
    return withNativeHostLaunch(this.executable, () => {
      if (this.failure) throw this.failure;
      if (this.closed || Date.now() >= deadline) throw new SessionFailure("key", "timeout");
      if (this.child) return this.child;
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

  async readKeys(identities: readonly SessionRegistryIdentity[], deadline: number): Promise<PromiseSettledResult<Buffer>[]> {
    if (!identities.length) return [];
    if (this.batchRequested || identities.length > MAX_KEYS || !identities.every(isSessionRegistryIdentity)) {
      throw new SessionFailure("key", "invalid");
    }
    this.batchRequested = true;
    const cutoff = Math.min(deadline, this.deadline);
    const brokerDeadline = cutoff - REPLY_RESERVE_MS;
    const child = await this.start(brokerDeadline);
    if (Date.now() >= brokerDeadline) throw new SessionFailure("key", "timeout");
    // K, count (uint32), absolute deadline (uint64 Unix ms), then UUID/PID pairs.
    // An absolute deadline also accounts for slow native process startup.
    const request = Buffer.alloc(13 + 40 * identities.length);
    request[0] = 0x4b;
    request.writeUInt32LE(identities.length, 1);
    request.writeBigUInt64LE(BigInt(brokerDeadline), 5);
    identities.forEach((identity, index) => {
      const offset = 13 + index * 40;
      request.write(identity.sessionId, offset, 36, "ascii");
      request.writeUInt32LE(identity.pid, offset + 36);
    });
    return this.exchange(child, request, identities.length, cutoff);
  }

  private exchange(child: ChildProcess, request: Buffer, count: number, deadline: number): Promise<PromiseSettledResult<Buffer>[]> {
    return new Promise((resolve, reject) => {
      const stdout = child.stdout!, stdin = child.stdin!;
      const results: PromiseSettledResult<Buffer>[] = [];
      let data: Buffer = Buffer.alloc(0), settled = false;
      const finish = (error?: Error): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        stdout.pause();
        stdout.off("data", onData);
        stdout.off("error", onError);
        stdin.off("error", onError);
        child.off("error", onError);
        child.off("close", onClose);
        data.fill(0);
        if (error) {
          for (const result of results) if (result.status === "fulfilled") result.value.fill(0);
          this.abort(error);
          reject(error);
        } else resolve(results);
      };
      const onError = (error: Error) => finish(this.failure ?? nativeHostLaunchFailure(this.executable) ?? sessionFailure(error, "key", "helper"));
      const onClose = () => finish(this.failure ?? new SessionFailure("key", "helper"));
      const onData = (chunk: Buffer) => {
        if (settled) { chunk.fill(0); return; }
        if (data.length + chunk.length > (count - results.length) * (4 + MAX_KEY_REPLY)) {
          chunk.fill(0); finish(new SessionFailure("key", "invalid")); return;
        }
        const next = Buffer.concat([data, chunk]);
        data.fill(0); chunk.fill(0); data = next;
        let offset = 0;
        while (data.length - offset >= 4) {
          const length = data.readUInt32LE(offset);
          if (length < 1 || length > MAX_KEY_REPLY || results.length === count) {
            finish(new SessionFailure("key", "invalid")); return;
          }
          if (data.length - offset < length + 4) break;
          const response = data.subarray(offset + 4, offset + 4 + length);
          if (response[0] === 0 && length === 33) {
            results.push({ status: "fulfilled", value: Buffer.from(response.subarray(1)) });
          } else if (response[0] === 1) {
            results.push({ status: "rejected", reason: classifyBrokerFailure(response.subarray(1), "key") ?? new SessionFailure("key", "helper") });
          } else {
            finish(new SessionFailure("key", "invalid")); return;
          }
          offset += length + 4;
        }
        if (results.length === count) {
          finish(offset === data.length ? undefined : new SessionFailure("key", "invalid"));
          return;
        }
        if (offset) {
          const remaining = Buffer.from(data.subarray(offset));
          data.fill(0); data = remaining;
        }
      };
      const timer = setTimeout(() => finish(new SessionFailure("key", "timeout")), Math.max(1, deadline - Date.now()));
      stdout.on("data", onData);
      stdout.once("error", onError);
      stdin.once("error", onError);
      child.once("error", onError);
      child.once("close", onClose);
      stdout.resume();
      stdin.write(request, error => { if (error) onError(error); });
    });
  }

  /** Called only after the batch replies have been consumed. The caller installs
   * the existing lock protocol listeners before sending L. */
  forLock(): Promise<ChildProcess> {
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
