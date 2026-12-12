import type { ChildProcess } from "child_process";
import { classifyBrokerFailure, isSessionRegistryIdentity, type SessionRegistryIdentity } from "./sessionRegistryKey";
import { nativeHostLaunchFailure, SessionFailure, spawnNativeHost, withNativeHostLaunch } from "./sessionFailure";

type Mode = "attach" | "shutdown" | "security";
type Pending = {
  stage: number; pid: number; deadline: number;
  finish: (error?: Error, bytes?: Buffer) => void;
};

const securityPrefix = "\\\\.\\pipe\\vscode-r-console-";
const MAX_REPLY = 4096;

/** One operation owns stdin. Each field has its own correlation ID and deadline. */
export class WindowsHelper {
  private child?: ChildProcess;
  private launching?: Promise<void>;
  private error?: Error;
  private sequence = 0;
  private readonly pending = new Map<number, Pending>();
  private readonly retired = new Set<number>();
  private carry: Buffer = Buffer.alloc(0);
  private readonly purpose: "key" | "attachment";

  constructor(private readonly file: string, private readonly mode: Mode) {
    this.purpose = mode === "security" ? "attachment" : "key";
  }

  get failed(): boolean { return !!this.error; }

  private launch(): Promise<void> {
    return this.launching ??= withNativeHostLaunch(this.file, () => {
      if (this.error || !this.pending.size) { this.launching = undefined; return; }
      const args = this.mode === "security" ? ["--secure-session-pipes"] : ["--session-requests", this.mode];
      const child = this.child = spawnNativeHost(this.file, args,
        { stdio: ["pipe", "pipe", "ignore"], shell: false, windowsHide: true }, this.purpose);
      const fail = () => this.dispose(nativeHostLaunchFailure(this.file) ?? new SessionFailure(this.purpose, "helper"));
      child.once("error", fail);
      child.once("close", fail);
      child.stdin!.on("error", fail);
      child.stdout!.on("error", fail);
      child.stdout!.on("data", (chunk: Buffer) => this.receive(chunk));
    }).catch(error => this.dispose(error instanceof SessionFailure ? error : new SessionFailure(this.purpose, "helper")));
  }

  private receive(chunk: Buffer): void {
    if (this.error) { chunk.fill(0); return; }
    const data = Buffer.concat([this.carry, chunk]);
    this.carry.fill(0); chunk.fill(0);
    let offset = 0;
    try {
      while (data.length - offset >= 16) {
        const id = data.readUInt32LE(offset), size = data.readUInt32LE(offset + 4);
        const item = this.pending.get(id);
        const pid = data.readUInt32LE(offset + 8), stage = data[offset + 12], status = data[offset + 13];
        if (size > MAX_REPLY || status > 1 || data.readUInt16LE(offset + 14) ||
            (!item && !this.retired.has(id)) || (item && (stage !== item.stage || pid !== item.pid))) {
          return this.dispose(new SessionFailure(this.purpose, "invalid"));
        }
        if (data.length - offset < 16 + size) break;
        const bytes = data.subarray(offset + 16, offset + 16 + size);
        if (item) {
          if (Date.now() >= item.deadline) item.finish(new SessionFailure(this.purpose, "timeout"));
          else if (status) item.finish(classifyBrokerFailure(bytes, this.purpose) ?? new SessionFailure(this.purpose, "helper"));
          else if (stage === 1 ? !size : size !== (stage === 5 ? 0 : 32)) item.finish(new SessionFailure(this.purpose, "invalid"));
          else item.finish(undefined, Buffer.from(bytes));
        } else this.retired.delete(id);
        offset += 16 + size;
      }
      this.carry = Buffer.from(data.subarray(offset));
    } finally { data.fill(0); }
  }

  async request(index: number, worker: number, target: SessionRegistryIdentity | string,
    stage: 1 | 2 | 3 | 5, deadline: number, signal?: AbortSignal): Promise<Buffer> {
    if (signal?.aborted) throw new DOMException("Session request cancelled", "AbortError");
    if (this.error) throw this.error;
    if (Date.now() >= deadline) throw new SessionFailure(this.purpose, "timeout");
    const security = this.mode === "security";
    if (index < 0 || index >= (security ? 256 : 65536) || worker < 0 || worker > 3 ||
        security !== (stage === 5) || (stage === 3 && this.mode !== "attach") ||
        (typeof target === "string" ? !security || !target.startsWith(securityPrefix) ||
          !/^[0-9a-f]{12}$/.test(target.slice(securityPrefix.length)) : security || !isSessionRegistryIdentity(target))) {
      throw new SessionFailure(this.purpose, "invalid");
    }
    const pid = typeof target === "string" ? 0 : target.pid;
    // The response echoes this member index and per-operation sequence together.
    const id = ++this.sequence * 65536 + index;
    const frame = Buffer.alloc(56);
    frame.writeBigUInt64LE(BigInt(deadline));
    frame.writeUInt32LE(id, 8); frame.writeUInt32LE(pid, 12);
    frame[16] = stage; frame[17] = worker;
    frame.write(typeof target === "string" ? target.slice(securityPrefix.length) : target.sessionId, 20, "ascii");
    return new Promise<Buffer>((resolve, reject) => {
      const finish = (error?: Error, bytes?: Buffer) => {
        this.pending.delete(id);
        clearTimeout(timer);
        signal?.removeEventListener("abort", abort);
        if (error) reject(error); else resolve(bytes!);
      };
      const cancel = (error: Error) => { this.retired.add(id); finish(error); };
      const abort = () => cancel(new DOMException("Session request cancelled", "AbortError"));
      const timer = setTimeout(() => cancel(new SessionFailure(this.purpose, "timeout")), deadline - Date.now());
      signal?.addEventListener("abort", abort, { once: true });
      this.pending.set(id, { stage, pid, deadline, finish });
      void this.launch().then(() => {
        if (!this.pending.has(id)) return;
        if (Date.now() >= deadline) return cancel(new SessionFailure(this.purpose, "timeout"));
        this.child!.stdin!.write(frame);
      }).catch(() => this.dispose(new SessionFailure(this.purpose, "helper")));
    });
  }

  dispose(error?: Error): void {
    if (this.error) return;
    this.error = error ?? new SessionFailure(this.purpose, "helper");
    for (const item of this.pending.values()) item.finish(this.error);
    this.carry.fill(0);
    const child = this.child;
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    if (error) { child.kill(); return; }
    child.stdin!.end();
    const timer = setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) child.kill();
    }, 250);
    timer.unref();
    child.once("close", () => clearTimeout(timer));
  }
}

/** Reserve decisions, never listeners. Members release even if no pipe is needed. */
export class PipeSecuritySelection {
  private helper?: WindowsHelper;
  private count = 0;
  private pending = 0;

  member(signal?: AbortSignal) {
    const index = this.count++;
    const controller = new AbortController();
    let finished = false, requested = false;
    this.pending++;
    const finish = () => {
      if (finished) return;
      finished = true;
      signal?.removeEventListener("abort", finish);
      controller.abort();
      if (!--this.pending) this.helper?.dispose();
    };
    signal?.addEventListener("abort", finish, { once: true });
    if (signal?.aborted) finish();
    return {
      selection: this,
      finish,
      secure: async (file: string, name: string) => {
        if (requested || finished) throw new SessionFailure("attachment", "invalid");
        requested = true;
        try {
          this.helper ??= new WindowsHelper(file, "security");
          await this.helper.request(index, 0, name, 5, Date.now() + 3500, controller.signal);
        } finally { finish(); }
      },
    };
  }
}

export type PipeMember = ReturnType<PipeSecuritySelection["member"]>;
