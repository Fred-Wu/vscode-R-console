import { BackendAuthenticationError } from "../backend/backendAuthentication";
import { assertBackendProtocolVersion } from "../backend/backendProtocol";
import { MAX_CONNECTION_ATTEMPTS, RECONNECT_RETRY_MS, SessionFailure, WINDOWS_BROKER_BUDGET_MS } from "./sessionFailure";
import { connectionMetadata, isSessionConnectionInfo, type SessionConnectionInfo, type SessionRegistryIdentity } from "./sessionRegistryKey";
import { WindowsHelper } from "./windowsHelper";

export type RuntimeAccess = { info: SessionConnectionInfo; credential: Buffer };
export type PreparedSessionAttachment = RuntimeAccess & {
  attempt: number;
  deadline: number;
  signal?: AbortSignal;
  retry: () => Promise<RuntimeAccess>;
  release: () => void;
};
type Job = { deadline: number; run: (worker: number) => Promise<void> };
type Replay = (read: () => Promise<Buffer | undefined>, signal: AbortSignal) => Promise<void>;

function token(secret: Buffer): Buffer {
  const credential = Buffer.alloc(64);
  const hex = "0123456789abcdef";
  try {
    for (let i = 0; i < 32; i++) {
      credential[2 * i] = hex.charCodeAt(secret[i] >>> 4);
      credential[2 * i + 1] = hex.charCodeAt(secret[i] & 15);
    }
    return credential;
  } finally { secret.fill(0); }
}

/** One queue for initial groups and retries, independent of TCP and integration. */
export class WindowsRuntimeSelection {
  private readonly helper: WindowsHelper;
  private readonly initial: Job[] = [];
  private readonly queue: Job[] = [];
  private readonly free = [3, 2, 1, 0];
  private remaining = 0;
  private members = 0;
  private nextIndex = 0;

  constructor(file: string, private readonly mode: "attach" | "shutdown") {
    this.helper = new WindowsHelper(file, mode);
  }

  /** Reserve asynchronous producers (for example, historical identity checks). */
  retain(): () => void {
    this.members++;
    let done = false;
    return () => {
      if (done) return;
      done = true;
      if (!--this.members) this.helper.dispose();
    };
  }

  private pump(): void {
    if (!this.remaining && this.initial.length && this.free.length) {
      const group = this.initial.splice(0, 4);
      this.remaining = group.length;
      const deadline = Date.now() + WINDOWS_BROKER_BUDGET_MS;
      for (const job of group) {
        job.deadline = deadline;
        this.queue.push(job);
      }
    }
    this.queue.sort((a, b) => a.deadline - b.deadline);
    while (this.queue.length && this.free.length) {
      const job = this.queue.shift()!, worker = this.free.pop()!;
      void job.run(worker).finally(() => {
        // A cancelled caller no longer holds up its group, but its native worker
        // stays reserved until the reply is drained or the helper is disposed.
        void this.helper.waitForWorker(worker).then(() => { this.free.push(worker); this.pump(); });
        this.pump();
      });
    }
  }

  private schedule<T>(work: (worker: number, cutoff: number) => Promise<T>, signal?: AbortSignal, retryDeadline?: number): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      let timer: NodeJS.Timeout | undefined;
      const remove = () => {
        if (timer) clearTimeout(timer);
        signal?.removeEventListener("abort", cancel);
      };
      const cancel = () => {
        const list = this.initial.includes(job) ? this.initial : this.queue;
        const index = list.indexOf(job);
        if (index < 0) return;
        list.splice(index, 1);
        if (!retryDeadline && list === this.queue) this.remaining--;
        remove();
        reject(signal?.aborted ? new DOMException("Session request cancelled", "AbortError") : new SessionFailure("key", "timeout"));
        this.pump();
      };
      const job: Job = {
        deadline: retryDeadline ?? 0,
        run: async worker => {
          remove();
          try {
            if (Date.now() >= job.deadline) throw new SessionFailure("key", "timeout");
            resolve(await work(worker, job.deadline));
          } catch (error) { reject(error); }
          finally { if (!retryDeadline) this.remaining--; }
        },
      };
      if (retryDeadline) {
        timer = setTimeout(cancel, Math.max(0, retryDeadline - Date.now()));
        this.queue.push(job);
      } else this.initial.push(job);
      signal?.addEventListener("abort", cancel, { once: true });
      if (signal?.aborted) cancel();
      else queueMicrotask(() => this.pump());
    });
  }

  private async attempt<T>(read: () => Promise<T>, deadline: number): Promise<{ value: T; attempt: number }> {
    for (let attempt = 1; ; attempt++) {
      try { return { value: await read(), attempt }; }
      catch (error) {
        if (this.mode !== "attach" || this.helper.failed || !(error instanceof SessionFailure && error.runtimeRetryable)
          || attempt >= MAX_CONNECTION_ATTEMPTS || Date.now() + RECONNECT_RETRY_MS >= deadline) throw error;
        await new Promise(resolve => setTimeout(resolve, RECONNECT_RETRY_MS));
      }
    }
  }

  private async lookup(identity: SessionRegistryIdentity, index: number, worker: number, deadline: number,
    signal?: AbortSignal, legacy?: { port: number; protocolVersion: number }): Promise<SessionConnectionInfo> {
    const bytes = await this.helper.request(index, worker, identity, 1, deadline, signal);
    try {
      let value: unknown;
      try { value = JSON.parse(bytes.toString("utf8")); }
      catch { throw new BackendAuthenticationError("Invalid session connection response"); }
      if (!isSessionConnectionInfo(value) || value.sessionId !== identity.sessionId || value.pid !== identity.pid ||
          (legacy && (value.port !== legacy.port || value.protocolVersion !== legacy.protocolVersion))) {
        throw new BackendAuthenticationError("Session connection identity mismatch");
      }
      return connectionMetadata(value);
    } finally { bytes.fill(0); }
  }

  /** Standalone startup already owns the initial token. Only verify the listener. */
  async startup(identity: SessionRegistryIdentity, deadline: number, signal?: AbortSignal): Promise<SessionConnectionInfo> {
    try {
      const result = await this.attempt(() => this.lookup(identity, 0, 0, deadline, signal), deadline);
      return result.value;
    } finally { this.helper.dispose(); }
  }

  private async restore(replay: Replay, read: Parameters<Replay>[0], deadline: number, signal?: AbortSignal): Promise<void> {
    const controller = new AbortController();
    let skip!: () => void;
    const expired = new Promise<void>(resolve => { skip = () => { controller.abort(); resolve(); }; });
    const timer = setTimeout(skip, Math.max(0, deadline - Date.now()));
    signal?.addEventListener("abort", skip, { once: true });
    if (signal?.aborted || Date.now() >= deadline) skip();
    try {
      // ReplayFileStore reports optional file/key errors separately. A cancelled
      // or expired load never invalidates an otherwise usable credential.
      await Promise.race([replay(read, controller.signal), expired]);
    } catch { /* Optional replay only. */ }
    finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", skip);
      controller.abort();
    }
  }

  async prepare(identity: SessionRegistryIdentity, signal?: AbortSignal, replay?: Replay,
    legacy?: { port: number; protocolVersion: number }): Promise<PreparedSessionAttachment> {
    const index = this.nextIndex++;
    const release = this.retain();
    const read = async (worker: number, deadline: number): Promise<RuntimeAccess> => {
      const info = await this.lookup(identity, index, worker, deadline, signal, legacy);
      if (!legacy) assertBackendProtocolVersion(info.protocolVersion);
      const credential = token(await this.helper.request(index, worker, identity, 2, deadline, signal));
      if (signal?.aborted) { credential.fill(0); throw new DOMException("Session request cancelled", "AbortError"); }
      return { info, credential };
    };
    try {
      return await this.schedule(async (worker, deadline) => {
        const finish = () => { clearTimeout(timer); signal?.removeEventListener("abort", finish); release(); };
        const timer = setTimeout(finish, deadline - Date.now());
        signal?.addEventListener("abort", finish, { once: true });
        // A slow file check cannot postpone credential retrieval. The key reader
        // waits for validated required data and shares the original group cutoff.
        const required = this.attempt(() => read(worker, deadline), deadline);
        const optional = replay && this.mode === "attach"
          ? this.restore(replay, async () => {
            if (!await required.catch(() => undefined) || signal?.aborted || Date.now() >= deadline) return;
            return this.helper.request(index, worker, identity, 3, deadline, signal);
          }, deadline, signal) : undefined;
        let prepared: RuntimeAccess | undefined;
        try {
          const { value, attempt } = await required;
          prepared = value;
          await optional;
          if (signal?.aborted) throw new DOMException("Session request cancelled", "AbortError");
          if (this.mode === "shutdown") finish();
          return {
            ...prepared, attempt, deadline, signal, release: finish,
            retry: () => this.schedule(read, signal, deadline),
          };
        } catch (error) {
          prepared?.credential.fill(0);
          finish();
          throw error;
        }
      }, signal);
    } catch (error) { release(); throw error; }
  }
}
