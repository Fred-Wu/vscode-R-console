import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from "crypto";
import * as fs from "fs";
import * as path from "path";
import * as os from "os";
import type * as vscode from "vscode";
import type { PersistedRTerminalState, PersistedRTerminalOptions } from "../../Terminal/rTerminal";
import type { RuntimeSessionReconnectInfo } from "../backend/runtimeBackend";
import { BackendAuthenticationError } from "../backend/backendAuthentication";
import { RuntimeSessionReconnectStore, type SessionReconnectStore, type SessionDiscovery } from "./sessionReconnectStore";
import { BACKEND_PROTOCOL_VERSION } from "../backend/backendProtocol";
import { isSessionRegistryIdentity, readSessionRegistryKey, type SessionRegistryIdentity, type SessionRegistryKeyReader } from "./sessionRegistryKey";
import { nativeHostLaunchFailure, SessionFailure, sessionFailure, SessionRetryState, spawnNativeHost, withNativeHostLaunch } from "./sessionFailure";

const REGISTRY_FORMAT = "r-console-session-records";
const MAX_REGISTRY_BYTES = 64 * 1024 * 1024;
const MAX_REGISTRY_SESSIONS = 256;
const KEY_READ_CONCURRENCY = 4;
const KEY_READ_BUDGET_MS = 5000;
class RegistryLimitError extends Error {}

async function readRegistryFile(file: string): Promise<string | undefined> {
  let handle: fs.promises.FileHandle;
  try { handle = await fs.promises.open(file, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return; throw error; }
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > MAX_REGISTRY_BYTES) throw new RegistryLimitError();
    // The inclusive end also bounds a file that grows after stat().
    const stream = handle.createReadStream({ autoClose: false, end: MAX_REGISTRY_BYTES });
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of stream) {
      size += chunk.length;
      if (size > MAX_REGISTRY_BYTES) throw new RegistryLimitError();
      chunks.push(chunk);
    }
    return Buffer.concat(chunks, size).toString("utf8");
  } finally { await handle.close(); }
}

async function mapRegistryEntries<T, U>(entries: readonly T[], visit: (entry: T) => Promise<U>): Promise<U[]> {
  const results = new Array<U>(entries.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(KEY_READ_CONCURRENCY, entries.length) }, async () => {
    while (next < entries.length) {
      const index = next++;
      results[index] = await visit(entries[index]);
    }
  }));
  return results;
}
type EncryptedSession = SessionRegistryIdentity & { iv: string; tag: string; ciphertext: string };
const digest = (value: string): string => createHash("sha256").update(value).digest("hex");
const identityKey = (identity: SessionRegistryIdentity): string => `${identity.sessionId}:${identity.pid}`;

function identityOf(record: unknown): SessionRegistryIdentity | undefined {
  if (!isObjectRecord(record) || !isObjectRecord(record.terminal) || !isObjectRecord(record.terminal.runtime)) return;
  const identity = { sessionId: record.terminal.runtime.sessionId,
    pid: record.terminal.runtime.pid ?? record.terminal.ui?.backendChildPid };
  return isSessionRegistryIdentity(identity) ? identity : undefined;
}

function base64(value: unknown, size?: number): Buffer {
  if (typeof value !== "string") throw new Error("Invalid encrypted registry");
  const bytes = Buffer.from(value, "base64");
  if (bytes.toString("base64") !== value || (size !== undefined && bytes.length !== size)) throw new Error("Invalid encrypted registry");
  return bytes;
}

export type TerminalContext =
  | { kind: "panel" }
  | { kind: "editor"; viewColumn: vscode.ViewColumn };

export type PersistedConsoleRecord = {
  terminal: PersistedRTerminalState;
  location: TerminalContext;
  terminalName?: string;
  /** Discovery supplies connection metadata, never a visual snapshot. */
  runtimeOnly?: true;
};

export async function getPersistentSessionRegistryPath(
  context: Pick<vscode.ExtensionContext, "storageUri" | "globalStorageUri" | "workspaceState">
): Promise<string> {
  if (context.storageUri) {
    return path.join(context.storageUri.fsPath, "persistent-sessions.json");
  }

  // Empty windows have separate workspaceState, which survives window reloads.
  const key = "persistentSessionWindowId";
  let windowId = context.workspaceState.get<string>(key);
  if (!windowId) {
    windowId = randomUUID();
    await context.workspaceState.update(key, windowId);
  }
  return path.join(context.globalStorageUri.fsPath, "folderless", windowId, "persistent-sessions.json");
}

export type LegacyConsoleRecord = {
  terminalName?: string;
  terminal: {
    options?: { cwd?: string };
    runtime: { sessionId: string; pid?: number; port: number; protocolVersion?: number; authToken?: string };
    ui?: { backendChildPid?: number };
  };
};
type ShutdownRecord = {
  terminalName?: string;
  terminal: {
    options?: { cwd?: string };
    runtime: SessionRegistryIdentity & { port: number; protocolVersion: number; authToken?: string };
  };
};
type SessionRecordCodec = {
  encode(record: unknown): unknown;
  decode(record: unknown): unknown;
};

function shutdownRecord(value: unknown): ShutdownRecord | undefined {
  if (!isObjectRecord(value) || !isObjectRecord(value.terminal)) return;
  const { runtime, ui } = value.terminal;
  if (!isObjectRecord(runtime)) return;
  // Only the historical unauthenticated format omitted both fields.
  const version = !Object.hasOwn(runtime, "protocolVersion") && !Object.hasOwn(runtime, "authToken")
    ? 1 : runtime.protocolVersion;
  if (!isPositiveInteger(version) || version >= BACKEND_PROTOCOL_VERSION) return;
  const credentialsValid = version === 1
    ? !Object.hasOwn(runtime, "authToken")
    : runtime.authToken === undefined || (typeof runtime.authToken === "string" && /^[0-9a-f]{64}$/.test(runtime.authToken));
  const identity = { sessionId: runtime.sessionId, pid: runtime.pid ?? ui?.backendChildPid };
  if (!credentialsValid || !isSessionRegistryIdentity(identity) ||
      !isPositiveInteger(runtime.port) || runtime.port > 65535) return;
  const cwd = isObjectRecord(value.terminal.options) && typeof value.terminal.options.cwd === "string"
    ? value.terminal.options.cwd : undefined;
  return { ...(typeof value.terminalName === "string" ? { terminalName: value.terminalName } : {}),
    terminal: { ...(cwd !== undefined ? { options: { cwd } } : {}),
      runtime: { ...identity, port: runtime.port, protocolVersion: version,
        ...(version >= 2 && runtime.authToken !== undefined ? { authToken: runtime.authToken } : {}) } } };
}

/** Read historical shutdown metadata without decoding encrypted replay or opening bootstraps. */
async function readHistoricalSessions(file: string): Promise<ShutdownRecord[]> {
  const original = await readRegistryFile(file);
  if (original === undefined) return [];
  const parsed: unknown = JSON.parse(original);
  if (!isObjectRecord(parsed) || !Array.isArray(parsed.sessions) || parsed.sessions.length > MAX_REGISTRY_SESSIONS) {
    throw new Error("Invalid historical registry");
  }
  if (Object.hasOwn(parsed, "format")) return [];
  return parsed.sessions.map(shutdownRecord).filter((entry): entry is ShutdownRecord => entry !== undefined);
}

function shutdownMetadata(entry: LegacyConsoleRecord): ShutdownRecord {
  const record = shutdownRecord(entry)!;
  delete record.terminal.runtime.authToken;
  return record;
}

export function isLegacyConsoleRecord(value: unknown): value is LegacyConsoleRecord {
  return shutdownRecord(value) !== undefined;
}

/** Strip obsolete draft fields from both historical records and new save requests. */
function withoutUnsubmittedInput(record: PersistedConsoleRecord): PersistedConsoleRecord {
  const ui = { ...record.terminal.ui } as PersistedRTerminalState["ui"] & { inputText?: unknown; inputCursorPosition?: unknown };
  delete ui.inputText;
  delete ui.inputCursorPosition;
  return { ...record, terminal: { ...record.terminal, ui } };
}

/** Retain incompatible records without ever passing them to authenticated reconnect. */
export class PersistentSessionRegistry {
  private legacyRecords: ShutdownRecord[] = [];
  private retirePlaintext = false;
  private readonly retainedBootstraps = new Set<string>();
  private readonly deferredBootstraps = new Map<string, ShutdownRecord>();
  private plaintextIdentities: (SessionRegistryIdentity | undefined)[] | undefined;
  private metadata: Record<string, unknown> = {};
  private readonly recordMetadata = new Map<string, Record<string, unknown>>();
  private writable = false;
  private initialized = false;
  private opaque: EncryptedSession[] = [];
  private readonly unrequestedReplay = new Set<string>();
  private encryptedRecords = new Map<string, EncryptedSession>();
  private readonly failedKeys = new Map<string, { failure: SessionFailure; retryAt: number }>();
  private deferredKeyReads = new Set<string>();
  private queue: Promise<unknown> = Promise.resolve();
  private scheduledSave: { records: unknown[]; generation: number; result: Promise<boolean> } | undefined;
  private originalDigest: string | undefined;
  private generation = 0;
  private disposed = false;
  private readonly reportedErrors = new Set<string>();
  private readonly writeRetry = new SessionRetryState();
  private readonly cleanupRetry = new SessionRetryState();
  private cleanupPending = false;
  private readFailure: SessionFailure | undefined;
  private rereadRequested = false;
  private readonly scope: string;
  private readonly notify = (message: string): void => this.reportError(message);

  constructor(readonly filePath: string, private readonly readKey: SessionRegistryKeyReader = readSessionRegistryKey,
    private readonly onError: (message: string) => void = () => {},
    private readonly nativeHelper = path.resolve(__dirname, "../../../bundled/bin",
      process.platform === "win32" ? "R_CONSOLE_HOST.exe" : "R_CONSOLE_HOST"),
    private readonly codec?: SessionRecordCodec) {
    this.scope = digest(path.resolve(filePath));
  }

  get legacySessions(): LegacyConsoleRecord[] {
    return this.legacyRecords.filter(entry => isProcessAlive(entry.terminal.runtime.pid));
  }

  get hasLegacyPersistence(): boolean {
    return this.plaintextIdentities !== undefined || this.legacyRecords.length > 0 || this.deferredBootstraps.size > 0;
  }

  get hasPendingCleanup(): boolean { return this.cleanupPending; }
  get cleanupRetryable(): boolean { return this.cleanupPending && this.cleanupRetry.retryable; }
  get savedSessionCheckIncomplete(): boolean {
    return !!this.readFailure || this.opaque.some(row => !this.unrequestedReplay.has(identityKey(row)) && !this.legacyRecords.some(entry => identityKey(entry.terminal.runtime) === identityKey(row)));
  }
  get failure(): SessionFailure | undefined {
    return this.cleanupRetry.failure ?? this.writeRetry.failure ?? this.readFailure ?? this.failedKeys.values().next().value?.failure
      ?? (this.savedSessionCheckIncomplete ? new SessionFailure("read", "invalid") : undefined);
  }

  retry(): void {
    this.writeRetry.retry();
    this.cleanupRetry.retry();
    this.rereadRequested = true;
    this.failedKeys.clear();
    this.reportedErrors.clear();
  }

  private writeFailed(error: unknown, operation: "save" | "cleanup"): void {
    if (operation === "cleanup") this.cleanupPending = true;
    const retry = operation === "cleanup" ? this.cleanupRetry : this.writeRetry;
    const failure = retry.fail(error, operation);
    failure.report(operation === "cleanup" ? this.onError : this.notify, retry.retryable);
  }

  private cleanupSucceeded(): void {
    this.cleanupRetry.retry();
    this.cleanupPending = false;
  }

  load(selected?: SessionRegistryIdentity): Promise<PersistedConsoleRecord[]> {
    this.scheduledSave = undefined;
    const pending = this.queue.then(() => this.loadInternal(selected === undefined, selected));
    this.queue = pending.catch(() => {});
    return pending;
  }

  /** Read envelope metadata for merging and cleanup without retrieving historical keys. */
  prepare(): Promise<void> {
    const pending = this.queue.then(async () => {
      if (!this.initialized || this.rereadRequested) await this.loadInternal(false, null);
    });
    this.queue = pending.catch(() => {});
    return pending;
  }

  /** Remove terminated runtimes independently of replay encoding and key retrieval. */
  cleanup(): Promise<boolean> {
    const pending = this.queue.then(() => this.cleanupInternal());
    this.queue = pending.catch(() => false);
    return pending;
  }

  /** A successfully started new console ends the obsolete plaintext lifecycle. */
  beginNewSession(): Promise<boolean> {
    this.retirePlaintext = true;
    return this.cleanup();
  }

  private async cleanupInternal(records?: unknown[]): Promise<boolean> {
    if (this.disposed || (!this.writable && !this.plaintextIdentities) || !this.cleanupRetry.allowed) return false;
    try {
      for (const entry of this.deferredBootstraps.values()) this.removeLegacyBootstrap(entry);
      if (!await this.cleanupPlaintext()) return false;
      return await this.cleanupRecords(records);
    } catch (error) {
      this.writeFailed(error, "cleanup");
      return false;
    }
  }

  private async loadInternal(cleanup = true, selected?: SessionRegistryIdentity | null): Promise<PersistedConsoleRecord[]> {
    if (this.disposed) return [];
    if (this.readFailure && !this.rereadRequested) return [];
    this.rereadRequested = false;
    this.initialized = true;
    this.writable = false;
    this.generation++;
    for (const [id, failure] of this.failedKeys) if (Number.isFinite(failure.retryAt)) this.failedKeys.delete(id);
    this.metadata = {};
    this.legacyRecords = [];
    this.plaintextIdentities = undefined;
    this.recordMetadata.clear();
    this.opaque = [];
    this.unrequestedReplay.clear();
    this.encryptedRecords.clear();
    try {
      const original = await readRegistryFile(this.filePath);
      this.originalDigest = original === undefined ? undefined : digest(original);
      const parsed: unknown = original === undefined ? { format: REGISTRY_FORMAT, version: 1, sessions: [] } : JSON.parse(original);
      if (!isObjectRecord(parsed) || !Array.isArray(parsed.sessions)) throw new Error("Invalid registry schema");
      if (parsed.sessions.length > MAX_REGISTRY_SESSIONS) throw new RegistryLimitError();
      let records: unknown[];
      const plaintext = parsed.format !== REGISTRY_FORMAT;
      if (!plaintext) {
        if (parsed.version !== 1) throw new Error("Unsupported registry format");
        const identities = new Set<string>();
        const entries = parsed.sessions.map((entry: unknown) => {
          if (!isSessionRegistryIdentity(entry) || !isObjectRecord(entry)) throw new Error("Invalid registry identity");
          const row = entry as EncryptedSession;
          const id = identityKey(row);
          if (identities.has(id)) throw new Error("Duplicate registry identity");
          identities.add(id);
          base64(row.iv, 12); base64(row.tag, 16); base64(row.ciphertext);
          return row;
        });
        this.encryptedRecords = new Map(entries.map(row => [identityKey(row), row]));
        const deferred = this.deferredKeyReads;
        this.deferredKeyReads = new Set();
        const scheduled = [...entries].sort((a, b) => Number(deferred.has(identityKey(b))) - Number(deferred.has(identityKey(a))));
        const deadline = Date.now() + KEY_READ_BUDGET_MS;
        let transferFailure: SessionFailure | undefined;
        const decoded = await mapRegistryEntries(scheduled, async row => {
          if (this.disposed) return;
          if (!isProcessAlive(row.pid)) return;
          if (selected !== undefined && (selected === null || identityKey(row) !== identityKey(selected))) {
            this.opaque.push(row);
            this.unrequestedReplay.add(identityKey(row));
            return;
          }
          let key: Buffer | undefined;
          try {
            if (Date.now() >= deadline) {
              this.deferredKeyReads.add(identityKey(row));
              throw new Error("Registry key retrieval budget exhausted");
            }
            key = await this.keyFor(row);
            const decipher = createDecipheriv("aes-256-gcm", key, base64(row.iv, 12));
            decipher.setAAD(this.associatedData(row));
            decipher.setAuthTag(base64(row.tag, 16));
            const partial = decipher.update(base64(row.ciphertext));
            let plaintext: Buffer | undefined;
            try {
              plaintext = Buffer.concat([partial, decipher.final()]);
              const value = JSON.parse(plaintext.toString("utf8"));
              if (!isObjectRecord(value) || identityKey(identityOf(value.record) ?? { sessionId: "", pid: 0 }) !== identityKey(row) ||
                  !isObjectRecord(value.metadata)) throw new Error("Registry identity mismatch");
              if (this.codec && !isLegacyConsoleRecord(value.record)) value.record = this.codec.decode(value.record);
              if (!isPersistedConsoleRecord(value.record) && !isLegacyConsoleRecord(value.record)) {
                this.opaque.push(row);
                return;
              }
              if (isPersistedConsoleRecord(value.record)) value.record = withoutUnsubmittedInput(value.record);
              this.recordMetadata.set(identityKey(row), value.metadata);
              return value;
            } finally { partial.fill(0); plaintext?.fill(0); }
          } catch (error) {
            if (error instanceof SessionFailure) transferFailure ??= error;
            this.opaque.push(row);
            return;
          } finally { key?.fill(0); }
        });
        const restored = new Map(decoded.map((value, index) => [identityKey(scheduled[index]), value] as const));
        const ordered = entries.map(row => restored.get(identityKey(row))).filter(value => value !== undefined);
        records = ordered.map(value => value.record);
        this.metadata = ordered.find(value => isPersistedConsoleRecord(value.record))?.metadata ?? {};
        if (transferFailure) {
          this.reportKeyFailure(transferFailure);
        } else if (this.opaque.some(row => selected === undefined || (selected !== null && identityKey(row) === identityKey(selected)))) this.reportError("Some saved R Console sessions could not be decrypted. Their encrypted records have been retained for retry.");
      } else {
        if (Object.hasOwn(parsed, "format")) throw new Error("Unsupported registry format");
        records = parsed.sessions;
      }
      this.legacyRecords = records.map(shutdownRecord).filter((entry): entry is ShutdownRecord => entry !== undefined);
      if (this.disposed) return [];
      this.readFailure = undefined;
      if (plaintext) {
        // The original file is the retry source. Keep it byte-for-byte until
        // every recorded session has ended or a new console has started.
        this.plaintextIdentities = records.map(identityOf);
        if (cleanup && this.cleanupRetry.allowed) {
          try { if (await this.cleanupPlaintext()) this.cleanupSucceeded(); }
          catch (error) { this.writeFailed(error, "cleanup"); }
        }
        return [];
      }
      // Keep old encrypted records in their original ciphertext until shutdown.
      const legacyIds = new Set(this.legacySessions.map(entry => identityKey(entry.terminal.runtime as SessionRegistryIdentity)));
      for (const [id, row] of this.encryptedRecords) {
        if (legacyIds.has(id)) this.opaque.push(row);
      }
      const sessions = records.filter(isPersistedConsoleRecord).filter(hasLivePersistedRuntime);
      this.writable = true;
      return sessions;
    } catch (error) {
      this.writable = false;
      this.readFailure = sessionFailure(error, "read", error instanceof RegistryLimitError || error instanceof SyntaxError ? "invalid" : "file");
      this.reportError(this.readFailure.message + " The existing file has been preserved and saving is disabled. Use Retry in Manage Persistent Sessions.");
      return [];
    }
  }

  save(sessions: PersistedConsoleRecord[]): Promise<boolean> {
    if (this.disposed || (!this.writable && !this.plaintextIdentities)) return Promise.resolve(false);
    if (sessions.length > MAX_REGISTRY_SESSIONS) {
      this.reportError("R Console has too many sessions to save. The existing saved data has been retained.");
      return Promise.resolve(false);
    }
    const validSessions = sessions.filter(isPersistedConsoleRecord).filter(hasLivePersistedRuntime);
    let records: unknown[];
    try { records = JSON.parse(JSON.stringify(validSessions.map(withoutUnsubmittedInput))); }
    catch { this.reportError("R Console could not encode its saved sessions. The existing file has been preserved."); return Promise.resolve(false); }
    if (this.scheduledSave?.generation === this.generation) {
      this.scheduledSave.records = records;
      return this.scheduledSave.result;
    }
    const generation = this.generation;
    const batch = { records, generation, result: Promise.resolve(false) };
    const pending = this.queue.then(async () => {
      if (this.scheduledSave === batch) this.scheduledSave = undefined;
      if (generation !== this.generation) return false;
      if (!await this.cleanupInternal(batch.records)) return false;
      if (!this.writeRetry.allowed) return false;
      return this.saveInternal(batch.records);
    });
    batch.result = pending;
    this.scheduledSave = batch;
    this.queue = pending.catch(() => false);
    return pending;
  }

  retainLegacyBootstrap(entry: ShutdownRecord): void {
    if (entry.terminal.runtime.protocolVersion === 1) this.retainedBootstraps.add(identityKey(entry.terminal.runtime));
  }

  releaseLegacyBootstraps(): void {
    this.retainedBootstraps.clear();
    for (const entry of this.deferredBootstraps.values()) {
      try { this.removeLegacyBootstrap(entry); }
      catch (error) { this.writeFailed(error, "cleanup"); }
    }
  }

  private removeLegacyBootstrap(entry: ShutdownRecord): void {
    // Protocol 4 introduced memory-only discovery. Historical paths are derived
    // from validated UUIDs; unlink never reads or follows a bootstrap symlink.
    if (entry.terminal.runtime.protocolVersion >= 4) return;
    const id = identityKey(entry.terminal.runtime);
    if (this.retainedBootstraps.has(id) && isProcessAlive(entry.terminal.runtime.pid)) {
      this.deferredBootstraps.set(id, entry);
      return;
    }
    const file = path.join(os.tmpdir(), `r-console-session-${entry.terminal.runtime.sessionId}.json`);
    try { fs.unlinkSync(file); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    this.deferredBootstraps.delete(id);
    this.retainedBootstraps.delete(id);
  }

  private async cleanupPlaintext(): Promise<boolean> {
    if (this.disposed) return false;
    for (const entry of this.legacyRecords) {
      if (!isProcessAlive(entry.terminal.runtime.pid)) this.removeLegacyBootstrap(entry);
    }
    if (!this.plaintextIdentities) return this.writable;
    const stopped = () => this.plaintextIdentities!.every(identity => identity !== undefined && !isProcessAlive(identity.pid));
    if (!this.retirePlaintext && !stopped()) {
      // Exited sessions' bootstraps were removed successfully. The remaining
      // registry belongs to live or unidentified sessions and stays untouched.
      this.cleanupSucceeded();
      return false;
    }
    await this.withFileLock(() => {
      this.assertRegistryUnchanged();
      if (!this.retirePlaintext && !stopped()) throw new Error("An old session process is still running");
      for (const entry of this.legacyRecords) this.removeLegacyBootstrap(entry);
      fs.rmSync(this.filePath, { force: true });
      this.originalDigest = undefined;
    });
    this.plaintextIdentities = undefined;
    this.legacyRecords = [];
    this.writable = true;
    return true;
  }

  forgetLegacySession(entry: LegacyConsoleRecord): Promise<boolean> {
    const pending = this.queue.then(async () => {
      if (this.disposed) return false;
      const selected = shutdownRecord(entry);
      if (!selected) return false;
      const id = identityKey(selected.terminal.runtime);
      if (isProcessAlive(selected.terminal.runtime.pid)) return false;
      if (!this.legacyRecords.some(item => identityKey(item.terminal.runtime) === id)) return this.cleanupInternal();
      if (!this.cleanupRetry.allowed) return false;
      try {
        this.removeLegacyBootstrap(selected);
        // Other live or unidentifiable rows keep the original file available.
        await this.cleanupPlaintext();
        if (!this.plaintextIdentities && !await this.cleanupRecords()) return false;
        this.legacyRecords = this.legacyRecords.filter(item => identityKey(item.terminal.runtime) !== id);
        return true;
      } catch (error) {
        this.writeFailed(error, "cleanup");
        return false;
      }
    });
    this.queue = pending.catch(() => false);
    return pending;
  }

  dispose(): void {
    this.disposed = true;
    this.writable = false;
    this.generation++;
  }

  private async keyFor(identity: SessionRegistryIdentity): Promise<Buffer> {
    const generation = this.generation;
    const id = identityKey(identity);
    const failure = this.failedKeys.get(id);
    if (failure && failure.retryAt > Date.now()) throw failure.failure;
    let key: Buffer;
    try { key = await this.readKey(identity); }
    catch (error) {
      const retryable = error instanceof BackendAuthenticationError ? error.retryable
        : error instanceof SessionFailure ? error.runtimeRetryable : true;
      const failure = sessionFailure(error, "key", error instanceof BackendAuthenticationError && !retryable ? "invalid" : "transport");
      this.failedKeys.set(id, { failure, retryAt: retryable ? Date.now() + 5000 : Infinity });
      throw failure;
    }
    this.failedKeys.delete(id);
    if (this.disposed || generation !== this.generation || key.length !== 32) {
      key.fill(0);
      throw new Error("Session key transfer cancelled or invalid");
    }
    return key;
  }

  private reportKeyFailure(failure: SessionFailure): void {
    if ([...this.failedKeys.values()].some(entry => entry.failure === failure && Number.isFinite(entry.retryAt))) {
      this.reportError(failure.message + " Current console replay will be saved when the key becomes available; the R session remains available.");
    } else failure.report(this.notify);
  }

  private associatedData(identity: SessionRegistryIdentity): Buffer {
    return Buffer.from(`${REGISTRY_FORMAT}:1:${this.scope}:${identityKey(identity)}`);
  }

  private reportError(message: string): void {
    if (this.disposed || this.reportedErrors.has(message)) return;
    this.reportedErrors.add(message);
    try { this.onError(message); } catch { /* Reporting must not interrupt persistence. */ }
  }

  private withFileLock(action: () => void): Promise<void> {
    return withNativeHostLaunch(this.nativeHelper, () => new Promise<void>((resolve, reject) => {
      if (this.disposed) { reject(new Error("Registry disposed before locking")); return; }
      const child = spawnNativeHost(this.nativeHelper, ["--lock-session-registry", this.filePath + ".lock"],
        { stdio: ["pipe", "pipe", "ignore"], shell: false, windowsHide: true }, "lock");
      let ready = "", ran = false, failure: unknown;
      const timer = setTimeout(() => {
        failure = new SessionFailure("lock", "timeout");
        child.kill();
      }, 3000);
      child.stdin!.on("error", () => { /* Exit reports failure; no credentials travel here. */ });
      child.stdout!.on("data", (chunk: Buffer) => {
        if (ran || failure) return;
        ready += chunk.toString("ascii");
        if (!"locked\n".startsWith(ready)) {
          failure = new SessionFailure("lock", "invalid");
          child.kill();
        } else if (ready === "locked\n") {
          ran = true;
          try {
            if (this.disposed) throw new Error("Registry disposed before saving");
            action();
          } catch (error) { failure = error; }
          child.stdin!.end();
        }
      });
      child.once("error", error => { clearTimeout(timer); reject(nativeHostLaunchFailure(this.nativeHelper) ?? sessionFailure(error, "lock", "helper")); });
      child.once("exit", code => {
        clearTimeout(timer);
        if (failure || !ran || code !== 0) reject(failure ?? new SessionFailure("lock", "helper", code === 75 ? "EBUSY" : undefined, code ?? undefined));
        else resolve();
      });
    }));
  }

  private assertRegistryUnchanged(): void {
    let fd: number | undefined;
    try { fd = fs.openSync(this.filePath, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    let current: string | undefined;
    if (fd !== undefined) {
      try {
        const stat = fs.fstatSync(fd);
        if (!stat.isFile() || stat.size > MAX_REGISTRY_BYTES) throw new RegistryLimitError();
        const hash = createHash("sha256"), buffer = Buffer.alloc(64 * 1024);
        let size = 0;
        for (;;) {
          const count = fs.readSync(fd, buffer, 0, Math.min(buffer.length, MAX_REGISTRY_BYTES + 1 - size), null);
          if (!count) break;
          size += count;
          if (size > MAX_REGISTRY_BYTES) throw new RegistryLimitError();
          hash.update(buffer.subarray(0, count));
        }
        current = hash.digest("hex");
      } finally { fs.closeSync(fd); }
    }
    if (current !== this.originalDigest) throw new SessionFailure("save", "changed");
  }

  private async writeRegistryRows(rows: EncryptedSession[], beforeWrite: () => void = () => {}): Promise<void> {
    if (!rows.length && this.originalDigest === undefined) { this.assertRegistryUnchanged(); beforeWrite(); return; }
    const temporary = `${this.filePath}.${randomUUID()}.tmp`;
    try {
      fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
      await this.withFileLock(() => {
        this.assertRegistryUnchanged();
        beforeWrite();
        if (!rows.length) {
          fs.rmSync(this.filePath, { force: true });
          this.originalDigest = undefined;
        } else {
          const encoded = JSON.stringify({ format: REGISTRY_FORMAT, version: 1, sessions: rows });
          if (Buffer.byteLength(encoded) > MAX_REGISTRY_BYTES) throw new RegistryLimitError();
          fs.writeFileSync(temporary, encoded, { encoding: "utf8", mode: 0o600, flag: "wx" });
          fs.renameSync(temporary, this.filePath);
          this.originalDigest = digest(encoded);
        }
      });
    } finally { try { fs.rmSync(temporary, { force: true }); } catch {} }
  }

  /** Cleanup retains other sessions' ciphertext and has its own retry lifecycle. */
  private async cleanupRecords(records?: unknown[]): Promise<boolean> {
    const retained = records && new Set(records.map(record => identityOf(record)).filter(isSessionRegistryIdentity).map(identityKey));
    const removed = new Set([...this.encryptedRecords].filter(([id, row]) =>
      !isProcessAlive(row.pid) || (!this.codec && retained && !retained.has(id) && !this.opaque.some(opaque => identityKey(opaque) === id))).map(([id]) => id));
    for (const id of this.failedKeys.keys()) {
      if ((retained && !retained.has(id) && !this.encryptedRecords.has(id)) ||
          !isProcessAlive(Number(id.slice(id.lastIndexOf(":") + 1)))) this.failedKeys.delete(id);
    }
    if (!removed.size && !(records?.length === 0 && this.encryptedRecords.size === 0 && this.originalDigest !== undefined)) {
      this.cleanupSucceeded();
      if (retained?.size === 0 && this.encryptedRecords.size === 0) {
        this.writeRetry.retry();
        this.reportedErrors.clear();
      }
      return true;
    }
    this.cleanupPending = true;
    try {
      const rows = [...this.encryptedRecords.values()].filter(row => !removed.has(identityKey(row)));
      await this.writeRegistryRows(rows);
      this.encryptedRecords = new Map(rows.map(row => [identityKey(row), row]));
      this.opaque = this.opaque.filter(row => !removed.has(identityKey(row)));
      this.legacyRecords = this.legacyRecords.filter(row => !removed.has(identityKey(row.terminal.runtime)));
      for (const id of removed) {
        this.recordMetadata.delete(id);
        this.failedKeys.delete(id);
      }
      this.cleanupSucceeded();
      if (!rows.length) { this.writeRetry.retry(); this.reportedErrors.clear(); }
      return true;
    } catch (error) {
      this.writeFailed(error, "cleanup");
      return false;
    }
  }

  private async saveInternal(records: unknown[]): Promise<boolean> {
    if (this.disposed || !this.writable) return false;
    try {
      const owned = records.map(record => ({ record, identity: identityOf(record) }));
      if (owned.some(item => !item.identity)) throw new Error("Saved record has no session key owner");
      const identities = owned.map(item => identityKey(item.identity!));
      if (new Set(identities).size !== identities.length) throw new Error("Duplicate saved session identity");
      // A current runtime supplies fresh visual replay even when older replay was unavailable.
      const opaque = (this.codec ? [...this.encryptedRecords.values()] : this.opaque).filter(row => isProcessAlive(row.pid) && !identities.includes(identityKey(row)))
        .sort((a, b) => Number(this.deferredKeyReads.has(identityKey(b))) - Number(this.deferredKeyReads.has(identityKey(a))));
      const alive = owned.filter(item => isProcessAlive(item.identity!.pid));
      if (alive.length + opaque.length > MAX_REGISTRY_SESSIONS) throw new RegistryLimitError();
      const deadline = Date.now() + KEY_READ_BUDGET_MS;
      const encrypted = await mapRegistryEntries(alive, async ({ record, identity }): Promise<PromiseSettledResult<EncryptedSession>> => {
        let key: Buffer | undefined;
        try {
          if (this.disposed || Date.now() >= deadline) throw new Error("Registry key retrieval budget exhausted");
          key = await this.keyFor(identity!);
          const iv = randomBytes(12);
          const cipher = createCipheriv("aes-256-gcm", key, iv);
          cipher.setAAD(this.associatedData(identity!));
          const plaintext = Buffer.from(JSON.stringify({ record: this.codec ? this.codec.encode(record) : record,
            metadata: this.recordMetadata.get(identityKey(identity!)) ?? this.metadata }));
          let ciphertext: Buffer;
          try { ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]); }
          finally { plaintext.fill(0); }
          return { status: "fulfilled", value: { ...identity!, iv: iv.toString("base64"), tag: cipher.getAuthTag().toString("base64"), ciphertext: ciphertext.toString("base64") } };
        } catch (reason) { return { status: "rejected", reason }; }
        finally { key?.fill(0); }
      });
      let incomplete = false;
      const rows = encrypted.flatMap((result, index) => {
        if (result.status === "fulfilled") return [result.value];
        incomplete = true;
        const previous = this.encryptedRecords.get(identityKey(alive[index].identity!));
        return previous ? [previous] : [];
      });
      if (this.disposed) return false;
      const nextRows = [...rows, ...opaque];
      const previousRows = [...this.encryptedRecords.values()];
      if (nextRows.length !== previousRows.length || nextRows.some((row, index) => row !== previousRows[index])) {
        await this.writeRegistryRows(nextRows);
      } else this.assertRegistryUnchanged();
      this.writeRetry.retry();
      this.legacyRecords = this.legacyRecords.filter(entry => isProcessAlive(entry.terminal.runtime.pid));
      const retained = new Set([...rows, ...opaque].map(identityKey));
      for (const id of this.recordMetadata.keys()) if (!retained.has(id)) this.recordMetadata.delete(id);
      for (const id of this.failedKeys.keys()) if (!retained.has(id) && !identities.includes(id)) this.failedKeys.delete(id);
      const saved = new Set(alive.filter((_, index) => encrypted[index]?.status === "fulfilled").map(item => identityKey(item.identity!)));
      this.opaque = this.opaque.filter(row => retained.has(identityKey(row)) && !saved.has(identityKey(row)));
      this.encryptedRecords = new Map([...rows, ...opaque].map(row => [identityKey(row), row]));
      if (incomplete) {
        const failure = encrypted.find(result => result.status === "rejected" && result.reason instanceof SessionFailure);
        if (failure?.status === "rejected") {
          this.reportKeyFailure(failure.reason as SessionFailure);
        } else this.reportError("Some R Console sessions could not be saved. Their previous encrypted records have been retained where available; other sessions were saved successfully.");
      }
      if (!incomplete && !this.savedSessionCheckIncomplete) this.reportedErrors.clear();
      return !incomplete;
    } catch (error) {
      this.writeFailed(error instanceof RegistryLimitError ? new SessionFailure("save", "invalid") : error,
        "save");
      return false;
    }
  }
}

/** The independent record contains only non-secret session identity and the options
 * needed to reopen the original runtime. A fresh view waits for live prompt state. */
function runtimeOnlyRecord(value: unknown): PersistedConsoleRecord | undefined {
  if (!isObjectRecord(value) || !isObjectRecord(value.terminal)) return;
  const identity = identityOf(value);
  const { runtime, options } = value.terminal;
  if (!identity || !isRuntimeSessionReconnectInfo(runtime) || !isPersistedRTerminalOptions(options)) return;
  return {
    terminal: {
      runtime: { ...identity, port: runtime.port, protocolVersion: runtime.protocolVersion },
      options: { rPath: options.rPath, rArgs: [...options.rArgs], bracketedPaste: options.bracketedPaste,
        ...(options.cwd !== undefined ? { cwd: options.cwd } : {}) },
      ui: {
        replay: { lines: [], finalRow: 0, cursorRow: 0, cursorCol: 0 },
        replayColumns: 80, replayRows: 24, mode: "starting", promptReady: false, promptKind: "main",
        promptVisible: false, replyPromptText: "", pendingPromptToken: false, pendingInitialPromptGap: false,
        lastWriteEndedWithNewline: true, hasReceivedOutput: false,
        backendChildPid: identity.pid,
      },
    },
    location: { kind: "panel" },
    runtimeOnly: true,
  };
}

/** Reconnect data belongs to the live runtime; the single encrypted file holds UI replay. */
export class PersistentSessionStorage {
  private readonly replay: PersistentSessionRegistry;
  private readonly scope: string;
  private readonly registered = new Set<string>();
  private legacyFileRecords: ShutdownRecord[] = [];
  private readonly legacyShutdownRecords = new Map<string, ShutdownRecord>();
  private startupInspection: Promise<LegacyConsoleRecord[]> | undefined;
  private readonly legacyRuntimeRecords = new Map<string, ShutdownRecord>();
  private readonly reportedErrors = new Set<string>();
  private reporting = true;
  private readonly registrationFailures = new Map<string, SessionFailure>();
  private readonly registrationReports = new Set<string>();
  discovery: Omit<SessionDiscovery, "records"> = { complete: false };
  private runtimeRecords = new Map<string, PersistedConsoleRecord>();
  private queue: Promise<unknown> = Promise.resolve();
  private scheduledSave: { records?: PersistedConsoleRecord[]; runtimes: PersistedConsoleRecord[]; reportErrors: boolean; result: Promise<boolean> } | undefined;
  private disposed = false;

  constructor(private readonly filePath: string, readKey: SessionRegistryKeyReader = readSessionRegistryKey,
    private readonly onError: (message: string) => void = () => {},
    readonly nativeHelper = path.resolve(__dirname, "../../../bundled/bin", process.platform === "win32" ? "R_CONSOLE_HOST.exe" : "R_CONSOLE_HOST"),
    private readonly reconnectStore: SessionReconnectStore = new RuntimeSessionReconnectStore(nativeHelper)) {
    this.scope = digest(path.resolve(filePath));
    this.replay = new PersistentSessionRegistry(filePath, readKey, message => {
      if (!this.disposed && this.reporting) onError(message);
    }, nativeHelper, {
      encode: record => {
        if (!isPersistedConsoleRecord(record)) throw new Error("Invalid console replay");
        const identity = identityOf(record);
        if (!identity || !this.registered.has(identityKey(identity))) throw new Error("Session registration unavailable in runtime");
        return { terminal: { runtime: identity, ui: record.terminal.ui },
          location: record.location, terminalName: record.terminalName };
      },
      decode: record => {
        const identity = identityOf(record);
        const entry = identity && this.runtimeRecords.get(identityKey(identity));
        if (entry && isObjectRecord(record) && isObjectRecord(record.terminal)) {
          return { terminal: { runtime: entry.terminal.runtime, options: entry.terminal.options, ui: record.terminal.ui },
            location: record.location, terminalName: record.terminalName };
        }
        // Replay is restored only for a runtime discovered through this scope.
        throw new Error("Runtime discovery required for replay restoration");
      },
    });
  }

  get legacySessions(): LegacyConsoleRecord[] {
    this.pruneLegacySessions();
    const entries = [...this.replay.legacySessions, ...this.legacyFileRecords, ...this.legacyRuntimeRecords.values(), ...this.legacyShutdownRecords.values()]
      .filter(entry => { const id = identityOf(entry); return id !== undefined && isProcessAlive(id.pid); });
    return [...new Map(entries.map(entry => [identityKey(identityOf(entry)!), shutdownMetadata(entry)])).values()];
  }

  get hasLegacyPersistence(): boolean {
    this.pruneLegacySessions();
    return this.replay.hasLegacyPersistence || this.legacyFileRecords.length > 0 || this.legacyRuntimeRecords.size > 0 || this.legacyShutdownRecords.size > 0;
  }

  get hasPendingCleanup(): boolean { return this.replay.hasPendingCleanup; }
  get savedSessionCheckIncomplete(): boolean { return this.replay.savedSessionCheckIncomplete; }
  get cleanupRetryable(): boolean { return this.replay.cleanupRetryable; }
  get failure(): SessionFailure | undefined {
    this.pruneRegistrations();
    return this.replay.failure ?? nativeHostLaunchFailure(this.nativeHelper) ?? this.registrationFailures.values().next().value;
  }

  retry(): void {
    this.replay.retry();
    this.reconnectStore.retry?.();
    this.registrationFailures.clear();
    this.registrationReports.clear();
    this.reportedErrors.clear();
  }

  /** Called only after the user confirms shutdown of this historical identity. */
  async resolveLegacySession(entry: LegacyConsoleRecord): Promise<LegacyConsoleRecord> {
    const selected = shutdownRecord(entry);
    if (!selected || this.disposed) throw new Error("Invalid old session identity");
    const retainedRecord = this.legacyShutdownRecords.get(identityKey(selected.terminal.runtime));
    if (retainedRecord && identityKey(retainedRecord.terminal.runtime) === identityKey(selected.terminal.runtime)
      && retainedRecord.terminal.runtime.port === selected.terminal.runtime.port
      && retainedRecord.terminal.runtime.protocolVersion === selected.terminal.runtime.protocolVersion) return shutdownRecord(retainedRecord)!;
    if (this.legacyRuntimeRecords.has(identityKey(selected.terminal.runtime))) return shutdownMetadata(selected);
    let records: ShutdownRecord[];
    try { records = await readHistoricalSessions(this.filePath); }
    catch (error) { throw sessionFailure(error, "read", error instanceof SyntaxError ? "invalid" : "file"); }
    const match = records.find(record => identityKey(record.terminal.runtime) === identityKey(selected.terminal.runtime)
      && record.terminal.runtime.port === selected.terminal.runtime.port
      && record.terminal.runtime.protocolVersion === selected.terminal.runtime.protocolVersion);
    if (!match) throw new Error("The old session's saved identity has changed. Refresh Manage Persistent Sessions.");
    return match;
  }

  beginNewSession(): Promise<boolean> {
    const pending = this.queue.then(async () => {
      // Capture the startup offer before retiring its original file. R is already running.
      await this.startupInspection?.catch(() => {});
      if (this.disposed) return false;
      await this.replay.prepare();
      const complete = await this.replay.beginNewSession();
      if (complete) this.legacyFileRecords = [];
      return complete;
    });
    this.queue = pending.catch(() => false);
    return pending;
  }

  /** Confirmed-exit cleanup preserves survivors' ciphertext without saving snapshots. */
  cleanup(): Promise<boolean> {
    const pending = this.queue.then(async () => {
      if (this.disposed) return false;
      await this.replay.prepare();
      const complete = await this.replay.cleanup();
      this.legacyFileRecords = this.legacyFileRecords.filter(entry => isProcessAlive(entry.terminal.runtime.pid));
      return complete;
    });
    this.queue = pending.catch(() => false);
    return pending;
  }

  forgetLegacySession(entry: LegacyConsoleRecord, reportErrors = true): Promise<boolean> {
    const pending = this.queue.then(async () => {
      this.reporting = reportErrors;
      try {
        const runtime = identityOf(entry);
        if (!runtime || isProcessAlive(runtime.pid)) return false;
        await this.replay.prepare();
        if (this.disposed || !await this.replay.forgetLegacySession(entry)) return false;
        const identity = identityOf(entry);
        if (identity) {
          this.legacyRuntimeRecords.delete(identityKey(identity));
          this.legacyShutdownRecords.delete(identityKey(identity));
          this.legacyFileRecords = this.legacyFileRecords.filter(item => identityKey(item.terminal.runtime) !== identityKey(identity));
        }
        return true;
      } finally { this.reporting = true; }
    });
    this.queue = pending.catch(() => false);
    return pending;
  }

  /** Metadata-only upgrade check, independent of broker discovery and replay work. */
  inspectLegacySessions(startup = false): Promise<LegacyConsoleRecord[]> {
    const inspection = (async () => {
      if (this.disposed) return [];
      const historical = await readHistoricalSessions(this.filePath);
      if (this.disposed) return [];
      this.legacyFileRecords = historical.map(shutdownMetadata);
      const live = this.legacyFileRecords.filter(entry => isProcessAlive(entry.terminal.runtime.pid));
      this.pruneLegacySessions();
      for (const original of historical) {
        if (!isProcessAlive(original.terminal.runtime.pid)) continue;
        const id = identityKey(original.terminal.runtime);
        if (!this.legacyShutdownRecords.has(id) && this.legacyShutdownRecords.size >= MAX_REGISTRY_SESSIONS) continue;
        this.legacyShutdownRecords.set(id, original);
        this.replay.retainLegacyBootstrap(original);
      }
      return live;
    })();
    if (startup) this.startupInspection = inspection;
    return inspection;
  }

  /** Dismissal ends the startup check; surviving sessions remain manageable in memory. */
  releaseStartupLegacySessions(): void {
    this.startupInspection = undefined;
  }

  private pruneLegacySessions(): void {
    for (const [id, entry] of this.legacyShutdownRecords) {
      if (!isProcessAlive(entry.terminal.runtime.pid)) this.legacyShutdownRecords.delete(id);
    }
    this.legacyFileRecords = this.legacyFileRecords.filter(entry => isProcessAlive(entry.terminal.runtime.pid));
    for (const [id, entry] of this.legacyRuntimeRecords) {
      if (!isProcessAlive(entry.terminal.runtime.pid)) this.legacyRuntimeRecords.delete(id);
    }
  }

  /** Enumerate brokers only for an explicit manager open or refresh. */
  async discover(): Promise<PersistedConsoleRecord[]> {
    if (this.disposed) return [];
    this.reconnectStore.retry?.();
    this.pruneRegistrations();
    const records = new Map<string, PersistedConsoleRecord>();
    this.pruneLegacySessions();
    try {
      const discovered = await this.reconnectStore.load(this.scope);
      if (this.disposed) return [];
      this.discovery = { complete: discovered.complete, failure: discovered.failure };
      for (const value of discovered.records) {
        const legacy = shutdownRecord(value);
        if (legacy && isProcessAlive(legacy.terminal.runtime.pid) && this.legacyRuntimeRecords.size < MAX_REGISTRY_SESSIONS) {
          delete legacy.terminal.runtime.authToken;
          this.legacyRuntimeRecords.set(identityKey(legacy.terminal.runtime), legacy);
          continue;
        }
        const entry = runtimeOnlyRecord(value);
        if (!entry || !hasLivePersistedRuntime(entry) || records.size >= MAX_REGISTRY_SESSIONS) continue;
        const id = identityKey(identityOf(entry)!);
        records.set(id, entry);
        this.registered.add(id);
      }
    } catch (error) { this.discovery = { complete: false, failure: sessionFailure(error, "discovery") }; }
    try {
      await this.inspectLegacySessions();
    } catch (error) {
      this.discovery = { complete: false, failure: sessionFailure(error, "read") };
    }
    return [...records.values()];
  }

  /** Optional output is retrieved only for the selected discovered runtime. */
  restoreReplay(entry: PersistedConsoleRecord): Promise<PersistedConsoleRecord> {
    const pending = this.queue.then(async () => {
      if (this.disposed || !entry.runtimeOnly) return entry;
      const identity = identityOf(entry);
      if (!identity || !this.registered.has(identityKey(identity))) return entry;
      this.runtimeRecords.set(identityKey(identity), entry);
      try {
        const restored = await this.replay.load(identity);
        return restored.find(record => identityKey(identityOf(record)!) === identityKey(identity)) ?? entry;
      } finally { this.runtimeRecords.clear(); }
    });
    this.queue = pending.catch(() => {});
    return pending;
  }

  save(sessions: PersistedConsoleRecord[], reportErrors = true): Promise<boolean> {
    if (this.disposed) return Promise.resolve(false);
    if (sessions.length > MAX_REGISTRY_SESSIONS || new Set(sessions.map(entry => {
      const id = identityOf(entry); return id && identityKey(id);
    })).size !== sessions.length) {
      this.report("R Console has too many or duplicate sessions to save. Existing saved data has been retained.");
      return Promise.resolve(false);
    }
    sessions = sessions.filter(entry => !entry.runtimeOnly);
    const runtimes = sessions.map(runtimeOnlyRecord).filter((entry): entry is PersistedConsoleRecord => entry !== undefined);
    if (runtimes.length !== sessions.length) {
      this.report("R Console cannot save invalid session identities or credential-bearing records.");
      return Promise.resolve(false);
    }
    let records: PersistedConsoleRecord[] | undefined;
    try { records = JSON.parse(JSON.stringify(sessions)); }
    catch { this.report("R Console could not encode its console replay. Existing replay data has been preserved."); }
    if (this.scheduledSave) {
      this.scheduledSave.records = records;
      this.scheduledSave.runtimes = runtimes;
      this.scheduledSave.reportErrors = reportErrors;
      return this.scheduledSave.result;
    }
    const batch = { records, runtimes, reportErrors, result: Promise.resolve(false) };
    const pending = this.queue.then(async () => {
      if (this.scheduledSave === batch) this.scheduledSave = undefined;
      if (this.disposed) return false;
      this.reporting = batch.reportErrors;
      try {
        this.pruneRegistrations();
        await this.replay.prepare();
        await this.replay.cleanup();
        const failures: SessionFailure[] = [];
        let complete = true;
        const deadline = Date.now() + KEY_READ_BUDGET_MS;
        await mapRegistryEntries(batch.runtimes, async entry => {
          const identity = identityOf(entry)!;
          const id = identityKey(identity);
          if (!isProcessAlive(identity.pid) || this.registered.has(id)) return;
          try {
            if (this.registrationFailures.has(id)) throw this.registrationFailures.get(id);
            if (this.disposed || Date.now() >= deadline) throw new Error("Runtime registration budget exhausted");
            await this.registerRuntime(entry.terminal.runtime, entry.terminal.options);
          } catch (error) {
            complete = false;
            failures.push(sessionFailure(error, "registration"));
          }
        });
        if (this.disposed) return false;
        const unresolved = new Set(failures.map(failure => failure.message));
        for (const message of this.registrationReports) if (!unresolved.has(message)) this.registrationReports.delete(message);
        for (const failure of failures) failure.report(message => {
          if (!this.reporting || this.registrationReports.has(failure.message)) return;
          this.registrationReports.add(failure.message);
          this.onError(message);
        });
        this.pruneLegacySessions();
        const replaySaved = batch.records !== undefined && await this.replay.save(batch.records.filter(entry => {
          const identity = identityOf(entry);
          return identity !== undefined && this.registered.has(identityKey(identity));
        }));
        if (!this.replay.hasLegacyPersistence) this.legacyFileRecords = [];
        return complete && replaySaved;
      } finally { this.reporting = true; }
    });
    batch.result = pending;
    this.scheduledSave = batch;
    this.queue = pending.catch(() => false);
    return pending;
  }

  private pruneRegistrations(): void {
    for (const id of new Set([...this.registered, ...this.registrationFailures.keys()])) {
      if (isProcessAlive(Number(id.slice(id.lastIndexOf(":") + 1)))) continue;
      this.registered.delete(id);
      this.clearRegistrationFailure(id);
    }
  }

  private clearRegistrationFailure(id: string): void {
    const previous = this.registrationFailures.get(id);
    this.registrationFailures.delete(id);
    if (previous && ![...this.registrationFailures.values()].some(failure => failure.message === previous.message)) {
      this.registrationReports.delete(previous.message);
    }
  }

  /** Register a new runtime independently of discovery and the replay save queue. */
  async registerRuntime(runtime: RuntimeSessionReconnectInfo, options: PersistedRTerminalOptions): Promise<void> {
    if (this.disposed) throw new Error("Session registration storage has been disposed");
    const entry = runtimeOnlyRecord({ terminal: { runtime, options } });
    if (!entry) throw new Error("Invalid runtime registration");
    const identity = identityOf(entry)!;
    const id = identityKey(identity);
    if (this.registered.has(id)) return;
    const previous = this.registrationFailures.get(id);
    if (previous && !previous.runtimeRetryable) throw previous;
    try {
      await this.reconnectStore.save(identity, this.scope, { terminal: {
        runtime: entry.terminal.runtime, options: entry.terminal.options,
      } });
    } catch (error) {
      const failure = sessionFailure(error, "registration");
      this.registrationFailures.set(id, failure);
      throw failure;
    }
    if (this.disposed) throw new Error("Session registration storage has been disposed");
    this.clearRegistrationFailure(id);
    this.registered.add(id);
  }

  private report(message: string): void {
    if (this.disposed || !this.reporting || this.reportedErrors.has(message)) return;
    this.reportedErrors.add(message);
    try { this.onError(message); } catch {}
  }

  dispose(): void {
    this.disposed = true;
    this.scheduledSave = undefined;
    this.runtimeRecords.clear();
    this.registered.clear();
    this.legacyRuntimeRecords.clear();
    this.legacyFileRecords = [];
    this.releaseStartupLegacySessions();
    this.legacyShutdownRecords.clear();
    this.replay.releaseLegacyBootstraps();
    this.replay.dispose();
  }
}

export function getPersistedRuntimePid(state: { ui?: { backendChildPid?: number }; runtime: { pid?: number } }): number | undefined {
  const runtimePid = state.runtime.pid;
  if (isPositiveInteger(runtimePid)) {
    return runtimePid;
  }

  const backendChildPid = state.ui?.backendChildPid;
  return isPositiveInteger(backendChildPid) ? backendChildPid : undefined;
}

export function hasLivePersistedRuntime(entry: PersistedConsoleRecord): boolean {
  const pid = getPersistedRuntimePid(entry.terminal);
  return typeof pid !== "number" || isProcessAlive(pid);
}

function isPersistedConsoleRecord(value: unknown): value is PersistedConsoleRecord {
  if (!isObjectRecord(value)) {
    return false;
  }
  if (!isPersistedRTerminalState(value.terminal)) {
    return false;
  }
  if (!isPersistedTerminalContext(value.location)) {
    return false;
  }
  if (value.terminalName !== undefined && typeof value.terminalName !== "string") {
    return false;
  }
  return true;
}

function isPersistedRTerminalState(value: unknown): value is PersistedRTerminalState {
  if (!isObjectRecord(value)) {
    return false;
  }
  return (
    isPersistedRTerminalOptions(value.options) &&
    isRuntimeSessionReconnectInfo(value.runtime) &&
    isPersistedUiSnapshot(value.ui)
  );
}

function isPersistedRTerminalOptions(value: unknown): value is PersistedRTerminalOptions {
  if (!isObjectRecord(value)) {
    return false;
  }
  if (typeof value.rPath !== "string" || value.rPath.trim().length === 0) {
    return false;
  }
  if (!Array.isArray(value.rArgs) || value.rArgs.some((entry) => typeof entry !== "string")) {
    return false;
  }
  if (typeof value.bracketedPaste !== "boolean") {
    return false;
  }
  if (value.cwd !== undefined && typeof value.cwd !== "string") {
    return false;
  }
  return true;
}

function isRuntimeSessionReconnectInfo(
  value: unknown
): value is PersistedRTerminalState["runtime"] {
  if (!isObjectRecord(value)) {
    return false;
  }
  if (typeof value.sessionId !== "string" || value.sessionId.trim().length === 0) {
    return false;
  }
  if (value.protocolVersion !== BACKEND_PROTOCOL_VERSION) return false;
  if (!isPositiveInteger(value.port) || value.port > 65535 || Object.hasOwn(value, "authToken")) {
    return false;
  }
  if (value.pid !== undefined && !isPositiveInteger(value.pid)) {
    return false;
  }
  return true;
}

function isPersistedUiSnapshot(value: unknown): value is PersistedRTerminalState["ui"] {
  if (!isObjectRecord(value) || !isPersistedReplaySnapshot(value.replay)) {
    return false;
  }
  if (!isPositiveInteger(value.replayColumns) || !isPositiveInteger(value.replayRows)) {
    return false;
  }
  if (!["starting", "ready", "executing", "reply", "closed"].includes(String(value.mode))) {
    return false;
  }
  if (!["main", "cont"].includes(String(value.promptKind))) {
    return false;
  }
  if (
    typeof value.promptReady !== "boolean" ||
    typeof value.promptVisible !== "boolean" ||
    typeof value.replyPromptText !== "string" ||
    typeof value.pendingPromptToken !== "boolean" ||
    typeof value.pendingInitialPromptGap !== "boolean" ||
    typeof value.lastWriteEndedWithNewline !== "boolean" ||
    typeof value.hasReceivedOutput !== "boolean"
  ) {
    return false;
  }
  if (value.backendChildPid !== undefined && !isPositiveInteger(value.backendChildPid)) {
    return false;
  }
  return true;
}

function isPersistedReplaySnapshot(
  value: unknown
): value is PersistedRTerminalState["ui"]["replay"] {
  if (!isObjectRecord(value)) {
    return false;
  }
  if (!Array.isArray(value.lines) || value.lines.some((line) => typeof line !== "string")) {
    return false;
  }
  return (
    isNonNegativeInteger(value.finalRow) &&
    isNonNegativeInteger(value.cursorRow) &&
    isNonNegativeInteger(value.cursorCol)
  );
}

function isPersistedTerminalContext(value: unknown): value is TerminalContext {
  if (!isObjectRecord(value) || typeof value.kind !== "string") {
    return false;
  }
  if (value.kind === "panel") {
    return true;
  }
  return value.kind === "editor" && typeof value.viewColumn === "number";
}

function isPositiveInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value > 0;
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

export function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function isObjectRecord(value: unknown): value is Record<string, any> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

