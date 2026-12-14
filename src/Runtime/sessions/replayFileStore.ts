import { createCipheriv, createDecipheriv, createHash, randomBytes } from "crypto";
import * as fs from "fs";
import * as path from "path";
import type { PersistedConsoleRecord } from "./persistentSessionRegistry";
import { isProcessAlive } from "./persistentSessionRegistry";
import { isSessionRegistryIdentity, type SessionRegistryIdentity, type SessionRegistryKeyReader } from "./sessionRegistryKey";
import { ReplaySaveHelper } from "./replaySaveHelper";
import { beforeDeadline, DEACTIVATION_BUDGET_MS, type ReplaySaveCheck } from "./replayLifecycle";
import { sessionFailure, SessionFailure } from "./sessionFailure";

const FORMAT = "r-console-replay";
const MAX_BYTES = 64 * 1024 * 1024;
const MAX_SESSIONS = 256;
export type ReplayLoadKeyReader = (identity: SessionRegistryIdentity, signal?: AbortSignal) => Promise<Buffer | undefined>;
export type ReplayCodec = {
  encode(record: unknown): unknown;
  decode(record: unknown, entry: PersistedConsoleRecord): PersistedConsoleRecord;
};

function base64(value: unknown, size?: number): Buffer {
  if (typeof value !== "string" || value.length === 0) throw new Error("Invalid replay");
  const result = Buffer.from(value, "base64");
  if (result.toString("base64") !== value || (size !== undefined && result.length !== size)) throw new Error("Invalid replay");
  return result;
}

export class ReplayFileStore {
  private readonly operations = new Map<string, Promise<unknown>>();
  private readonly saves = new Map<string, Set<AbortController>>();
  private readonly loads = new Map<string, Set<AbortController>>();
  private readonly closing = new Set<string>();
  private readonly cancelled = new WeakSet<AbortController>();

  beginClose(identity: SessionRegistryIdentity): () => void {
    const file = this.filePath(identity);
    this.closing.add(file);
    for (const load of this.loads.get(file) ?? []) load.abort();
    for (const save of this.saves.get(file) ?? []) {
      this.cancelled.add(save);
      save.abort();
    }
    return () => this.closing.delete(file);
  }

  private readonly pendingClears = new Set<string>();
  private disposed = false;
  failure: SessionFailure | undefined;
  hasPendingCleanup = false;

  constructor(private readonly directory: string, private readonly scope: string,
    private readonly readKey: SessionRegistryKeyReader, private readonly report: (message: string) => void,
    private readonly codec: ReplayCodec, private readonly helper?: string) {}

  filePath(identity: SessionRegistryIdentity): string {
    if (!isSessionRegistryIdentity(identity)) throw new Error("Invalid replay identity");
    const hash = createHash("sha256").update(`${this.scope}:${identity.sessionId}`).digest("hex");
    return path.join(this.directory, `${identity.pid}-${hash}.replay`);
  }

  private associatedData(identity: SessionRegistryIdentity): Buffer {
    return Buffer.from(`${FORMAT}:1:${this.scope}:${identity.sessionId}:${identity.pid}`);
  }

  private failed(error: unknown, operation: "read" | "save" | "cleanup"): void {
    this.failure = sessionFailure(error, operation);
    this.report(this.failure.message);
    if (operation === "cleanup") this.hasPendingCleanup = true;
  }

  private queue<T>(file: string, action: () => Promise<T>): Promise<T> {
    const work = (this.operations.get(file) ?? Promise.resolve()).then(action);
    const settled = work.catch(() => {});
    this.operations.set(file, settled);
    void settled.then(() => { if (this.operations.get(file) === settled) this.operations.delete(file); });
    return work;
  }

  // This can finish after a save or its deadline. Never truncate an existing file.
  private async createEmpty(file: string, pid: number): Promise<void> {
    await fs.promises.mkdir(this.directory, { recursive: true });
    if (this.disposed || !isProcessAlive(pid)) return;
    try {
      const handle = await fs.promises.open(file, "ax", 0o600);
      await handle.close();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
  }

  // Keep the optional startup attempt off the queue used for saves and reattachment.
  async create(identity: SessionRegistryIdentity): Promise<void> {
    const file = this.filePath(identity);
    try { await this.createEmpty(file, identity.pid); }
    catch {
      // The next lifecycle save creates a missing file and reports any persistent failure.
      return;
    }
    // Close may have already removed the session while the open was in progress.
    if (!isProcessAlive(identity.pid)) await this.removeEndedFile(file, identity.pid);
  }

  private async clearFile(file: string): Promise<void> {
    let handle: fs.promises.FileHandle | undefined;
    try {
      handle = await this.open(file);
      if (this.closing.has(file)) return;
      await handle.truncate(0);
      this.pendingClears.delete(file);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") this.pendingClears.delete(file);
      else { this.pendingClears.add(file); this.failed(error, "cleanup"); }
    }
    finally { await handle?.close().catch(error => this.failed(error, "cleanup")); }
  }

  async clear(identity: SessionRegistryIdentity): Promise<void> {
    const file = this.filePath(identity);
    if (this.closing.has(file)) return;
    for (const save of this.saves.get(file) ?? []) save.abort();
    await this.queue(file, () => this.clearFile(file));
  }

  private async open(file: string): Promise<fs.promises.FileHandle> {
    const handle = await fs.promises.open(file, fs.constants.O_WRONLY | fs.constants.O_NONBLOCK | (fs.constants.O_NOFOLLOW ?? 0));
    try {
      if (!(await handle.stat()).isFile()) throw new Error("Replay is not a regular file");
      return handle;
    } catch (error) { await handle.close(); throw error; }
  }

  async load(identity: SessionRegistryIdentity, entry: PersistedConsoleRecord,
    readKey: ReplayLoadKeyReader = this.readKey, signal?: AbortSignal): Promise<PersistedConsoleRecord | undefined> {
    const file = this.filePath(identity);
    const controller = new AbortController();
    const abort = () => controller.abort();
    const check = () => {
      if (controller.signal.aborted) throw new DOMException("Session replay restoration cancelled", "AbortError");
    };
    if (this.disposed || this.closing.has(file) || signal?.aborted) abort();
    check();
    signal?.addEventListener("abort", abort, { once: true });
    const loads = this.loads.get(file) ?? new Set<AbortController>();
    loads.add(controller);
    this.loads.set(file, loads);
    for (const save of this.saves.get(file) ?? []) save.abort();
    return this.queue(file, async () => {
      let key: Buffer | undefined, partial: Buffer | undefined, plaintext: Buffer | undefined;
      try {
        check();
        const handle = await fs.promises.open(file, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK | (fs.constants.O_NOFOLLOW ?? 0));
        let contents: Buffer;
        try {
          check();
          const stat = await handle.stat();
          check();
          if (!stat.isFile() || stat.size > MAX_BYTES) throw new Error("Invalid replay file");
          const chunks: Buffer[] = [];
          let size = 0;
          for await (const chunk of handle.createReadStream({ autoClose: false, end: MAX_BYTES, signal: controller.signal })) {
            check();
            size += chunk.length;
            if (size > MAX_BYTES) throw new Error("Replay is too large");
            chunks.push(chunk);
          }
          check();
          contents = Buffer.concat(chunks);
        } finally { await handle.close(); }
        check();
        if (!contents.length) return;
        const value = JSON.parse(contents.toString("utf8"));
        if (value?.format !== FORMAT || value.version !== 1 || value.pid !== identity.pid) throw new Error("Invalid replay identity");
        const iv = base64(value.iv, 12), tag = base64(value.tag, 16), ciphertext = base64(value.ciphertext);
        key = await readKey(identity, controller.signal);
        check();
        if (!key) return;
        if (key.length !== 32) throw new Error("Replay key unavailable");
        if (this.helper) await new Promise<void>(resolve => setImmediate(resolve));
        check();
        const decipher = createDecipheriv("aes-256-gcm", key, iv);
        decipher.setAAD(this.associatedData(identity));
        decipher.setAuthTag(tag);
        partial = decipher.update(ciphertext);
        plaintext = Buffer.concat([partial, decipher.final()]);
        check();
        const record = this.codec.decode(JSON.parse(plaintext.toString("utf8")), entry);
        this.failure = undefined;
        return record;
      } catch (error) {
        check();
        if ((error as Error)?.name === "AbortError") throw error;
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") this.failed(error, "read");
      }
      finally { key?.fill(0); partial?.fill(0); plaintext?.fill(0); }
    }).finally(() => {
      signal?.removeEventListener("abort", abort);
      loads.delete(controller);
      if (!loads.size) this.loads.delete(file);
    });
  }

  async save(records: PersistedConsoleRecord[], canContinue?: ReplaySaveCheck): Promise<boolean> {
    if (this.closing.size) records = records.filter(record => !this.closing.has(this.filePath(record.terminal.runtime as SessionRegistryIdentity)));
    if (this.disposed || !records.length) return !this.disposed;
    if (records.length > MAX_SESSIONS) { this.failed(new Error("Too many replay files"), "save"); return false; }
    const identities = records.map(record => record.terminal.runtime as SessionRegistryIdentity);
    if (!identities.every(isSessionRegistryIdentity) || new Set(identities.map(identity => this.filePath(identity))).size !== records.length) {
      this.failed(new Error("Invalid or duplicate replay identity"), "save"); return false;
    }
    const deadline = canContinue?.deadline ?? Date.now() + DEACTIVATION_BUDGET_MS;
    const helper = this.helper ? new ReplaySaveHelper(this.helper, deadline) : undefined;
    const keys = helper?.readKeys(identities);
    let totalBytes = 0, pendingKeys = records.length;
    const keyFinished = () => { if (--pendingKeys === 0) helper?.dispose(); };
    const results = await Promise.all(records.map((record, index) => {
      const identity = identities[index], file = this.filePath(identity), controller = new AbortController();
      const saves = this.saves.get(file) ?? new Set<AbortController>();
      for (const save of saves) save.abort();
      saves.add(controller);
      this.saves.set(file, saves);
      const check = () => {
        if (this.disposed || controller.signal.aborted || Date.now() >= deadline || (canContinue && !canContinue())) throw new SessionFailure("save", "timeout");
      };
      const key = this.keyBeforeDeadline(() => keys?.[index] ?? this.readKey(identity, controller.signal), deadline, controller.signal);
      void key.then(keyFinished, keyFinished);
      return this.queue(file, async () => {
        let secret: Buffer | undefined, plaintext: Buffer | undefined, handle: fs.promises.FileHandle | undefined;
        let writing = false;
        try {
          secret = await key;
          check();
          if (!isProcessAlive(identity.pid)) throw new Error("Runtime ended before saving");
          if (secret.length !== 32) throw new Error("Invalid replay key");
          plaintext = Buffer.from(JSON.stringify(this.codec.encode(record)));
          if (plaintext.length > MAX_BYTES) throw new Error("Replay is too large");
          const iv = randomBytes(12), cipher = createCipheriv("aes-256-gcm", secret, iv);
          cipher.setAAD(this.associatedData(identity));
          const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
          const encoded = Buffer.from(JSON.stringify({ format: FORMAT, version: 1, pid: identity.pid,
            iv: iv.toString("base64"), tag: cipher.getAuthTag().toString("base64"), ciphertext: ciphertext.toString("base64") }));
          check();
          if (totalBytes + encoded.length > MAX_BYTES) throw new Error("Replay is too large");
          totalBytes += encoded.length;
          try { handle = await this.open(file); }
          catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
            check();
            // A second stalled creation must also release the queue for reattachment.
            await beforeDeadline(this.createEmpty(file, identity.pid), deadline);
            // The lifecycle reports its own timeout. There was no old replay to clear.
            if (canContinue && !canContinue()) return false;
            check();
            handle = await this.open(file);
          }
          check();
          writing = true;
          await handle.truncate(0);
          check();
          await handle.writeFile(encoded, { signal: controller.signal });
          check();
          this.pendingClears.delete(file);
          return true;
        } catch (error) {
          const cancelled = this.cancelled.has(controller);
          if (cancelled && !writing) return true;
          if (!cancelled) this.failed(error, "save");
          if (handle) {
            try { await handle.truncate(0); this.pendingClears.delete(file); }
            catch (failure) { this.pendingClears.add(file); this.failed(failure, "cleanup"); }
          }
          else await this.clearFile(file);
          return cancelled;
        } finally {
          secret?.fill(0); plaintext?.fill(0);
          await handle?.close().catch(error => this.failed(error, this.cancelled.has(controller) ? "cleanup" : "save"));
          saves.delete(controller);
          if (!saves.size) this.saves.delete(file);
          canContinue?.settled?.(identity.sessionId);
        }
      });
    }));
    const complete = results.every(Boolean);
    if (complete && this.failure?.operation !== "cleanup") this.failure = undefined;
    return complete;
  }

  private keyBeforeDeadline(read: () => Promise<Buffer>, deadline: number, signal: AbortSignal): Promise<Buffer> {
    return new Promise((resolve, reject) => {
      let settled = false;
      const cancel = () => { if (!settled) { settled = true; reject(new SessionFailure("key", "timeout")); } };
      const timer = setTimeout(cancel, Math.max(1, deadline - Date.now()));
      signal.addEventListener("abort", cancel, { once: true });
      Promise.resolve().then(read).then(key => {
        if (settled || signal.aborted || Date.now() >= deadline) { key.fill(0); cancel(); }
        else { settled = true; resolve(key); }
      }, error => { if (!settled) { settled = true; reject(error); } }).finally(() => {
        clearTimeout(timer); signal.removeEventListener("abort", cancel);
      });
      if (signal.aborted || Date.now() >= deadline) cancel();
    });
  }

  private removeEndedFile(file: string, pid: number): Promise<boolean> {
    if (this.disposed || isProcessAlive(pid)) return Promise.resolve(false);
    for (const save of this.saves.get(file) ?? []) save.abort();
    return this.queue(file, async () => {
      if (this.disposed || isProcessAlive(pid)) return false;
      try { await fs.promises.unlink(file); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
          this.failed(error, "cleanup");
          return false;
        }
      }
      this.pendingClears.delete(file);
      return true;
    });
  }

  removeEndedSession(identity: SessionRegistryIdentity): Promise<boolean> {
    return this.removeEndedFile(this.filePath(identity), identity.pid);
  }

  async cleanup(): Promise<boolean> {
    if (this.disposed) return false;
    this.hasPendingCleanup = false;
    await Promise.all([...this.pendingClears].map(file => this.queue(file, async () => {
      if (this.pendingClears.has(file)) await this.clearFile(file);
    })));
    try {
      const files = await fs.promises.readdir(this.directory);
      await Promise.all(files.map(async name => {
        const match = /^([1-9][0-9]*)-[0-9a-f]{64}\.replay$/.exec(name);
        if (match && Number.isSafeInteger(Number(match[1]))) {
          await this.removeEndedFile(path.join(this.directory, name), Number(match[1]));
        }
      }));
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") this.failed(error, "cleanup"); }
    if (!this.hasPendingCleanup && this.failure?.operation === "cleanup") this.failure = undefined;
    return !this.hasPendingCleanup;
  }

  dispose(): void {
    this.disposed = true;
    for (const saves of this.saves.values()) for (const controller of saves) controller.abort();
    for (const loads of this.loads.values()) for (const controller of loads) controller.abort();
  }
}
