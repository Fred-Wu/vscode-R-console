import type { ChildProcess } from "child_process";
import { classifyBrokerFailure, isSessionRegistryIdentity, type SessionRegistryIdentity } from "./sessionRegistryKey";
import { nativeHostLaunchFailure, sessionFailure, SessionFailure, spawnNativeHost, withNativeHostLaunch } from "./sessionFailure";

const MAX_KEY_REPLY = 4096;
const MAX_KEYS = 256;

/** One helper streams authenticated keys; all file operations belong to the extension. */
export class ReplaySaveHelper {
  private child: ChildProcess | undefined;
  private finish: ((error: Error) => void) | undefined;
  private closed = false;

  constructor(private readonly executable: string, private readonly deadline: number) {}

  readKeys(identities: readonly SessionRegistryIdentity[]): Promise<Buffer>[] {
    const pending = identities.map(() => {
      let resolve!: (key: Buffer) => void, reject!: (error: Error) => void;
      const promise = new Promise<Buffer>((yes, no) => { resolve = yes; reject = no; });
      return { promise, resolve, reject, settled: false };
    });
    const fail = (error: Error) => {
      for (const item of pending) if (!item.settled) { item.settled = true; item.reject(error); }
    };
    if (!identities.length) return [];
    if (this.finish || this.closed || identities.length > MAX_KEYS || !identities.every(isSessionRegistryIdentity)) {
      fail(new SessionFailure("key", "invalid"));
      return pending.map(item => item.promise);
    }
    this.finish = fail;
    void withNativeHostLaunch(this.executable, () => {
      if (this.closed || Date.now() >= this.deadline) throw new SessionFailure("key", "timeout");
      const child = spawnNativeHost(this.executable, ["--replay-keys"],
        { stdio: ["pipe", "pipe", "ignore"], shell: false, windowsHide: true }, "key");
      this.child = child;
      let data: Buffer = Buffer.alloc(0), received = 0, done = false;
      const finish = (error?: Error) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        data.fill(0);
        if (error) {
          fail(error);
          if (child.exitCode === null && child.signalCode === null) child.kill();
        }
      };
      this.finish = finish;
      const onError = (error: Error) => finish(nativeHostLaunchFailure(this.executable) ?? sessionFailure(error, "key", "helper"));
      const timer = setTimeout(() => finish(new SessionFailure("key", "timeout")), Math.max(1, this.deadline - Date.now()));
      child.on("error", onError);
      child.stdin!.on("error", onError);
      child.stdout!.on("error", onError);
      child.once("close", () => finish(new SessionFailure("key", "helper")));
      child.stdout!.on("data", (chunk: Buffer) => {
        if (done) { chunk.fill(0); return; }
        if (data.length + chunk.length > (pending.length - received) * (8 + MAX_KEY_REPLY)) {
          chunk.fill(0); finish(new SessionFailure("key", "invalid")); return;
        }
        const next = Buffer.concat([data, chunk]);
        data.fill(0); chunk.fill(0); data = next;
        let offset = 0;
        while (data.length - offset >= 8) {
          const index = data.readUInt32LE(offset), length = data.readUInt32LE(offset + 4);
          if (index >= pending.length || pending[index].settled || length < 1 || length > MAX_KEY_REPLY) {
            finish(new SessionFailure("key", "invalid")); return;
          }
          if (data.length - offset < 8 + length) break;
          const response = data.subarray(offset + 8, offset + 8 + length), item = pending[index];
          if (response[0] === 0 && length === 33) {
            item.settled = true;
            item.resolve(Buffer.from(response.subarray(1)));
          } else if (response[0] === 1) {
            item.settled = true;
            item.reject(classifyBrokerFailure(response.subarray(1), "key") ?? new SessionFailure("key", "helper"));
          } else { finish(new SessionFailure("key", "invalid")); return; }
          received++;
          offset += 8 + length;
        }
        if (received === pending.length) {
          finish(offset === data.length ? undefined : new SessionFailure("key", "invalid"));
        } else if (offset) {
          const remaining = Buffer.from(data.subarray(offset));
          data.fill(0); data = remaining;
        }
      });
      const request = Buffer.alloc(12 + 40 * identities.length);
      request.writeUInt32LE(identities.length);
      request.writeBigUInt64LE(BigInt(this.deadline), 4);
      identities.forEach((identity, index) => {
        const offset = 12 + index * 40;
        request.write(identity.sessionId, offset, 36, "ascii");
        request.writeUInt32LE(identity.pid, offset + 36);
      });
      child.stdin!.end(request);
    }).catch(error => this.finish?.(sessionFailure(error, "key", "helper")));
    return pending.map(item => item.promise);
  }

  dispose(): void {
    this.closed = true;
    this.finish?.(new SessionFailure("key", "timeout"));
    if (this.child && this.child.exitCode === null && this.child.signalCode === null) this.child.kill();
  }
}
