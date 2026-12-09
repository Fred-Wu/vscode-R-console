import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from "crypto";
import * as fs from "fs";
import * as path from "path";
import * as os from "os";
import type * as vscode from "vscode";
import type { PersistedRTerminalState, PersistedRTerminalOptions } from "../../Terminal/rTerminal";
import type { RuntimeSessionReconnectInfo } from "../backend/runtimeBackend";
import { BackendAuthenticationError } from "../backend/backendAuthentication";
import { ReplaySaveHelper } from "./replaySaveHelper";
import { REPLAY_COMMIT_RESERVE_MS, type ReplaySaveCheck } from "./replayLifecycle";
import { RuntimeSessionReconnectStore, type SessionReconnectStore, type SessionDiscovery } from "./sessionReconnectStore";
import { BACKEND_PROTOCOL_VERSION } from "../backend/backendProtocol";
import { isSessionRegistryIdentity, readSessionRegistryKey, type SessionRegistryIdentity, type SessionRegistryKeyReader } from "./sessionRegistryKey";
import { nativeHostLaunchFailure, nativeHostLaunchPaused, SessionFailure, sessionFailure, SessionRetryState, spawnNativeHost, withNativeHostLaunch } from "./sessionFailure";

// Only pre-broker sessions need a durable discovery fallback.
const LEGACY_DISCOVERY_KEY = "rConsole.incompatibleSessions";
const REGISTRY_FORMAT = "r-console-session-records";
const MAX_REGISTRY_BYTES = 64 * 1024 * 1024;
const MAX_REGISTRY_SESSIONS = 256;
const KEY_READ_CONCURRENCY = 4;
const KEY_READ_BUDGET_MS = 5000;
class RegistryLimitError extends Error {}
class PersistenceDeferred extends Error {}
type PersistenceCheck = ReplaySaveCheck;
function checkPersistence(canContinue?: PersistenceCheck): void {
  if (canContinue && !canContinue()) throw new PersistenceDeferred();
}

/** End the key phase before the overall lifecycle deadline, even if a Unix
 * broker or an injected reader has not returned. Wipe any late key copy. */
function readKeyBeforeDeadline(readKey: SessionRegistryKeyReader, identity: SessionRegistryIdentity, deadline: number): Promise<Buffer> {
  if (Date.now() >= deadline) return Promise.reject(new SessionFailure("key", "timeout"));
  return new Promise((resolve, reject) => {
    let expired = false;
    const timeout = () => { expired = true; reject(new SessionFailure("key", "timeout")); };
    const timer = setTimeout(timeout, Math.max(1, deadline - Date.now()));
    Promise.resolve().then(() => {
      if (expired || Date.now() >= deadline) throw new SessionFailure("key", "timeout");
      return readKey(identity);
    }).then(key => {
      clearTimeout(timer);
      if (expired || Date.now() >= deadline) { key.fill(0); if (!expired) timeout(); }
      else resolve(key);
    }, error => {
      clearTimeout(timer);
      if (!expired) reject(error);
    });
  });
}

async function readRegistryFile(file: string, canContinue?: PersistenceCheck): Promise<string | undefined> {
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
    checkPersistence(canContinue);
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
    return path.join(context.storageUri.fsPath, `persistent-sessions-v${BACKEND_PROTOCOL_VERSION}.json`);
  }

  // Empty windows have separate workspaceState, which survives window reloads.
  const key = "persistentSessionWindowId";
  let windowId = context.workspaceState.get<string>(key);
  if (!windowId) {
    windowId = randomUUID();
    await context.workspaceState.update(key, windowId);
  }
  return path.join(context.globalStorageUri.fsPath, "folderless", windowId, `persistent-sessions-v${BACKEND_PROTOCOL_VERSION}.json`);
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

function shutdownRecord(value: unknown, credentials = true): ShutdownRecord | undefined {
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
  if ((credentials && !credentialsValid) || !isSessionRegistryIdentity(identity) ||
      !isPositiveInteger(runtime.port) || runtime.port > 65535) return;
  const cwd = isObjectRecord(value.terminal.options) && typeof value.terminal.options.cwd === "string"
    ? value.terminal.options.cwd : undefined;
  return { ...(typeof value.terminalName === "string" ? { terminalName: value.terminalName } : {}),
    terminal: { ...(cwd !== undefined ? { options: { cwd } } : {}),
      runtime: { ...identity, port: runtime.port, protocolVersion: version,
        ...(credentials && version >= 2 && runtime.authToken !== undefined ? { authToken: runtime.authToken } : {}) } } };
}

/** Read historical shutdown metadata without decoding encrypted replay or opening bootstraps. */
async function readHistoricalSessions(file: string, credentials = false): Promise<ShutdownRecord[]> {
  const original = await readRegistryFile(file);
  if (original === undefined) return [];
  const parsed: unknown = JSON.parse(original);
  if (!isObjectRecord(parsed) || !Array.isArray(parsed.sessions) || parsed.sessions.length > MAX_REGISTRY_SESSIONS) {
    throw new Error("Invalid historical registry");
  }
  if (Object.hasOwn(parsed, "format")) return [];
  return parsed.sessions.map(value => shutdownRecord(value, credentials)).filter((entry): entry is ShutdownRecord => entry !== undefined);
}

function shutdownMetadata(entry: LegacyConsoleRecord): ShutdownRecord {
  return shutdownRecord(entry, false)!;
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
  private plaintextIdentities: (SessionRegistryIdentity | undefined)[] | undefined;
  private metadata: Record<string, unknown> = {};
  private readonly recordMetadata = new Map<string, Record<string, unknown>>();
  private writable = false;
  private initialized = false;
  private readonly unreadableReplay = new Set<string>();
  private encryptedRecords = new Map<string, EncryptedSession>();
  private readonly failedKeys = new Map<string, { failure: SessionFailure; retryAt: number }>();
  private queue: Promise<unknown> = Promise.resolve();
  private scheduledSave: { records: unknown[]; generation: number; canContinue?: PersistenceCheck; result: Promise<boolean> } | undefined;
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
    private readonly codec?: SessionRecordCodec,
    private readonly combineSaveHelper = false) {
    this.scope = digest(path.resolve(filePath));
  }

  get legacySessions(): LegacyConsoleRecord[] {
    return this.legacyRecords.filter(entry => isProcessAlive(entry.terminal.runtime.pid));
  }

  get hasLegacyPersistence(): boolean {
    return this.plaintextIdentities !== undefined || this.legacyRecords.length > 0;
  }

  get hasPendingCleanup(): boolean { return this.cleanupPending; }
  get canSaveReplay(): boolean {
    return !this.disposed && !this.readFailure && !this.plaintextIdentities && this.writeRetry.allowed && this.cleanupRetry.allowed;
  }
  get cleanupRetryable(): boolean { return this.cleanupPending && this.cleanupRetry.retryable; }
  get failure(): SessionFailure | undefined {
    return this.cleanupRetry.failure ?? this.writeRetry.failure ?? this.readFailure ?? this.failedKeys.values().next().value?.failure
      ?? (this.unreadableReplay.size ? new SessionFailure("read", "invalid") : undefined);
  }

  retry(): void {
    this.writeRetry.retry();
    this.cleanupRetry.retry();
    this.rereadRequested = true;
    this.failedKeys.clear();
    this.reportedErrors.clear();
  }

  retryCleanup(): void {
    this.cleanupRetry.retry();
    this.rereadRequested = true;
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

  load(selected: SessionRegistryIdentity): Promise<PersistedConsoleRecord[]> {
    this.scheduledSave = undefined;
    const pending = this.queue.then(() => this.loadInternal(selected));
    this.queue = pending.catch(() => {});
    return pending;
  }

  /** Read envelope metadata for merging and cleanup without retrieving historical keys. */
  prepare(canContinue?: PersistenceCheck): Promise<void> {
    const pending = this.queue.then(async () => {
      checkPersistence(canContinue);
      if (!this.initialized || this.rereadRequested) await this.loadInternal(undefined, canContinue);
    });
    this.queue = pending.catch(() => {});
    return pending;
  }

  /** Remove terminated runtimes independently of replay encoding and key retrieval. */
  cleanup(canContinue?: PersistenceCheck): Promise<boolean> {
    const pending = this.queue.then(() => this.cleanupInternal(undefined, canContinue));
    this.queue = pending.catch(() => false);
    return pending;
  }

  private async cleanupInternal(records?: unknown[], canContinue?: PersistenceCheck): Promise<boolean> {
    if (this.disposed || (!this.writable && !this.plaintextIdentities) || !this.cleanupRetry.allowed) return false;
    try {
      checkPersistence(canContinue);
      if (!await this.cleanupPlaintext(canContinue)) return false;
      return await this.cleanupRecords(records, canContinue);
    } catch (error) {
      if (error instanceof PersistenceDeferred) return false;
      this.writeFailed(error, "cleanup");
      return false;
    }
  }

  private async loadInternal(selected?: SessionRegistryIdentity, canContinue?: PersistenceCheck): Promise<PersistedConsoleRecord[]> {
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
    this.unreadableReplay.clear();
    this.encryptedRecords.clear();
    try {
      const original = await readRegistryFile(this.filePath, canContinue);
      checkPersistence(canContinue);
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
        records = [];
        const row = selected && entries.find(entry => identityKey(entry) === identityKey(selected));
        if (row && isProcessAlive(row.pid)) {
          let key: Buffer | undefined;
          try {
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
              if (!isPersistedConsoleRecord(value.record) && !isLegacyConsoleRecord(value.record)) throw new Error("Invalid console replay");
              if (isPersistedConsoleRecord(value.record)) value.record = withoutUnsubmittedInput(value.record);
              this.recordMetadata.set(identityKey(row), value.metadata);
              this.metadata = value.metadata;
              records.push(value.record);
            } finally { partial.fill(0); plaintext?.fill(0); }
          } catch (error) {
            this.unreadableReplay.add(identityKey(row));
            if (error instanceof SessionFailure) this.reportKeyFailure(error);
            else this.reportError("The selected R Console replay could not be decrypted. Its encrypted record has been retained for retry.");
          } finally { key?.fill(0); }
        }
      } else {
        if (Object.hasOwn(parsed, "format")) throw new Error("Unsupported registry format");
        records = parsed.sessions;
      }
      this.legacyRecords = records.map(value => shutdownRecord(value, false)).filter((entry): entry is ShutdownRecord => entry !== undefined);
      if (this.disposed) return [];
      this.readFailure = undefined;
      if (plaintext) {
        // The original file is the retry source. Keep it byte-for-byte until
        // every recorded session has ended.
        this.plaintextIdentities = records.map(identityOf);
        return [];
      }
      const sessions = records.filter(isPersistedConsoleRecord).filter(hasLivePersistedRuntime);
      this.writable = true;
      return sessions;
    } catch (error) {
      if (error instanceof PersistenceDeferred) { this.initialized = false; throw error; }
      this.writable = false;
      this.readFailure = sessionFailure(error, "read", error instanceof RegistryLimitError || error instanceof SyntaxError ? "invalid" : "file");
      this.reportError(this.readFailure.message + " The existing file has been preserved and saving is disabled. Use Retry in Manage Persistent Sessions.");
      return [];
    }
  }

  save(sessions: PersistedConsoleRecord[], canContinue?: PersistenceCheck): Promise<boolean> {
    if (this.disposed || (!this.writable && !this.plaintextIdentities)) return Promise.resolve(false);
    if (canContinue && (!canContinue() || !this.canSaveReplay)) return Promise.resolve(false);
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
      if (this.scheduledSave.canContinue) this.scheduledSave.canContinue = canContinue;
      return this.scheduledSave.result;
    }
    const generation = this.generation;
    const batch = { records, generation, canContinue, result: Promise.resolve(false) };
    const pending = this.queue.then(async () => {
      if (this.scheduledSave === batch) this.scheduledSave = undefined;
      if (generation !== this.generation) return false;
      if (!await this.cleanupInternal(batch.records, batch.canContinue)) return false;
      if (!this.writeRetry.allowed || (batch.canContinue && !batch.canContinue())) return false;
      return this.saveInternal(batch.records, batch.canContinue);
    });
    batch.result = pending;
    this.scheduledSave = batch;
    this.queue = pending.catch(() => false);
    return pending;
  }

  private async removeLegacyBootstrap(entry: ShutdownRecord): Promise<void> {
    // Protocol 4 introduced memory-only discovery. Historical paths are derived
    // from validated UUIDs; unlink never reads or follows a bootstrap symlink.
    if (entry.terminal.runtime.protocolVersion >= 4) return;
    const file = path.join(os.tmpdir(), `r-console-session-${entry.terminal.runtime.sessionId}.json`);
    try { await fs.promises.unlink(file); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  }

  private async cleanupPlaintext(canContinue?: PersistenceCheck): Promise<boolean> {
    if (this.disposed) return false;
    for (const entry of this.legacyRecords) {
      if (!isProcessAlive(entry.terminal.runtime.pid)) await this.removeLegacyBootstrap(entry);
    }
    if (!this.plaintextIdentities) return this.writable;
    const stopped = () => this.plaintextIdentities!.every(identity => identity !== undefined && !isProcessAlive(identity.pid));
    if (!stopped()) {
      // Exited sessions' bootstraps were removed successfully. The remaining
      // registry belongs to live or unidentified sessions and stays untouched.
      this.cleanupSucceeded();
      return false;
    }
    await this.withFileLock(async () => {
      await this.assertRegistryUnchanged(canContinue);
      if (!stopped()) throw new Error("An old session process is still running");
      for (const entry of this.legacyRecords) await this.removeLegacyBootstrap(entry);
      return null;
    }, canContinue);
    this.originalDigest = undefined;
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
        await this.removeLegacyBootstrap(selected);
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

  private async keyFor(identity: SessionRegistryIdentity, readKey = this.readKey): Promise<Buffer> {
    const generation = this.generation;
    const id = identityKey(identity);
    const failure = this.failedKeys.get(id);
    if (failure && failure.retryAt > Date.now()) throw failure.failure;
    let key: Buffer;
    try { key = await readKey(identity); }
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
      this.reportError(failure.message + " Current console replay can be retried at the next save or in Manage Persistent Sessions; the R session remains available.");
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

  private withFileLock(action: () => Promise<string | null>, canContinue?: PersistenceCheck,
    helper?: ReplaySaveHelper): Promise<void> {
    const run = (child: ReturnType<typeof spawnNativeHost>) => new Promise<void>((resolve, reject) => {
      if (this.disposed || child.exitCode !== null || child.signalCode !== null || child.killed) {
        reject(new SessionFailure("lock", "helper")); return;
      }
      let ready = "", ran = false, failure: unknown;
      let work: Promise<void> = Promise.resolve();
      let completed = false;
      const assertLocked = (): void => {
        if (failure) throw failure;
        if (child.exitCode !== null || child.signalCode !== null || child.killed) {
          throw new SessionFailure("lock", "helper");
        }
        if (this.disposed) throw new Error("Registry disposed before saving");
      };
      const timeout = () => {
        failure = new SessionFailure("lock", "timeout");
        child.kill();
      };
      const remainingLockTime = () => Math.max(1, Math.min(3000, (canContinue?.deadline ?? Infinity) - Date.now()));
      let timer = setTimeout(timeout, remainingLockTime());
      child.stdin!.on("error", () => { /* Exit reports failure; no credentials travel here. */ });
      child.stdout!.on("data", (chunk: Buffer) => {
        if (failure) return;
        ready += chunk.toString("ascii");
        if (ran) return;
        if (!"locked\n".startsWith(ready)) {
          failure = new SessionFailure("lock", "invalid");
          child.kill();
        } else if (ready === "locked\n") {
          ran = true;
          clearTimeout(timer);
          // Lifecycle saves share one absolute deadline across key retrieval,
          // lock acquisition and commitment. Ordinary lock-only operations
          // retain the existing asynchronous-write behavior.
          if (helper || canContinue?.deadline !== undefined) timer = setTimeout(timeout, remainingLockTime());
          work = Promise.resolve().then(async () => {
            assertLocked();
            const temporary = await action();
            checkPersistence(canContinue);
            assertLocked();
            completed = true;
            child.stdin!.end(temporary === null ? "D" : "R" + temporary);
          }).catch(error => { failure ??= error; }).finally(() => {
            if (!completed) child.stdin!.end();
          });
        }
      });
      child.once("error", error => { clearTimeout(timer); reject(nativeHostLaunchFailure(this.nativeHelper) ?? sessionFailure(error, "lock", "helper")); });
      child.once("close", async code => {
        clearTimeout(timer);
        if (ran && !completed) failure ??= new SessionFailure("lock", "helper");
        await work;
        const fileError = /^locked\nerror:([A-Z]+)\n$/.exec(ready);
        if (fileError) failure ??= Object.assign(new Error("Registry commit failed"), { code: fileError[1] });
        if (failure || ready !== "locked\ncommitted\n" || code !== 0) reject(failure ?? new SessionFailure("lock", "helper", code === 75 ? "EBUSY" : undefined, code ?? undefined));
        else resolve();
      });
      if (helper) {
        child.stdout!.resume();
        child.stdin!.write("L", error => {
          if (error) { failure = sessionFailure(error, "lock", "helper"); child.kill(); }
        });
      }
    });
    if (helper) return helper.forLock().then(run);
    return withNativeHostLaunch(this.nativeHelper, () => {
      if (this.disposed) throw new Error("Registry disposed before locking");
      return run(spawnNativeHost(this.nativeHelper, ["--lock-session-registry", this.filePath + ".lock"],
        { stdio: ["pipe", "pipe", "ignore"], shell: false, windowsHide: true }, "lock"));
    });
  }

  private async assertRegistryUnchanged(canContinue?: PersistenceCheck): Promise<void> {
    let file: fs.promises.FileHandle | undefined;
    try { file = await fs.promises.open(this.filePath, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    let current: string | undefined;
    if (file !== undefined) {
      try {
        const stat = await file.stat();
        if (!stat.isFile() || stat.size > MAX_REGISTRY_BYTES) throw new RegistryLimitError();
        const hash = createHash("sha256"), buffer = Buffer.alloc(64 * 1024);
        let size = 0;
        for (;;) {
          const { bytesRead: count } = await file.read(buffer, 0, Math.min(buffer.length, MAX_REGISTRY_BYTES + 1 - size), null);
          checkPersistence(canContinue);
          if (!count) break;
          size += count;
          if (size > MAX_REGISTRY_BYTES) throw new RegistryLimitError();
          hash.update(buffer.subarray(0, count));
        }
        current = hash.digest("hex");
      } finally { await file.close(); }
    }
    if (current !== this.originalDigest) throw new SessionFailure("save", "changed");
  }

  private async writeRegistryRows(rows: EncryptedSession[], canContinue?: PersistenceCheck, helper?: ReplaySaveHelper): Promise<void> {
    if (!rows.length && this.originalDigest === undefined) { await this.assertRegistryUnchanged(canContinue); return; }
    const temporary = `${this.filePath}.${randomUUID()}.tmp`;
    let nextDigest: string | undefined;
    try {
      await fs.promises.mkdir(path.dirname(this.filePath), { recursive: true });
      await this.withFileLock(async () => {
        await this.assertRegistryUnchanged(canContinue);
        checkPersistence(canContinue);
        if (!rows.length) {
          return null;
        } else {
          const encoded = JSON.stringify({ format: REGISTRY_FORMAT, version: 1, sessions: rows });
          if (Buffer.byteLength(encoded) > MAX_REGISTRY_BYTES) throw new RegistryLimitError();
          nextDigest = digest(encoded);
          await fs.promises.writeFile(temporary, encoded, { encoding: "utf8", mode: 0o600, flag: "wx" });
          return temporary;
        }
      }, canContinue, helper);
      this.originalDigest = nextDigest;
    } finally { try { await fs.promises.rm(temporary, { force: true }); } catch {} }
  }

  /** Cleanup retains other sessions' ciphertext and has its own retry lifecycle. */
  private async cleanupRecords(records?: unknown[], canContinue?: PersistenceCheck): Promise<boolean> {
    checkPersistence(canContinue);
    const retained = records && new Set(records.map(record => identityOf(record)).filter(isSessionRegistryIdentity).map(identityKey));
    const removed = new Set([...this.encryptedRecords].filter(([, row]) => !isProcessAlive(row.pid)).map(([id]) => id));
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
      await this.writeRegistryRows(rows, canContinue);
      this.encryptedRecords = new Map(rows.map(row => [identityKey(row), row]));
      this.legacyRecords = this.legacyRecords.filter(row => !removed.has(identityKey(row.terminal.runtime)));
      for (const id of removed) {
        this.recordMetadata.delete(id);
        this.failedKeys.delete(id);
        this.unreadableReplay.delete(id);
      }
      this.cleanupSucceeded();
      if (!rows.length) { this.writeRetry.retry(); this.reportedErrors.clear(); }
      return true;
    } catch (error) {
      if (error instanceof PersistenceDeferred) return false;
      this.writeFailed(error, "cleanup");
      return false;
    }
  }

  private async saveInternal(records: unknown[], canContinue?: PersistenceCheck): Promise<boolean> {
    if (this.disposed || !this.writable) return false;
    // On Windows the existing verified key client and lock/commit code run in
    // one process. Unix already retrieves keys without spawning a helper.
    const saveDeadline = canContinue?.deadline ?? Date.now() + KEY_READ_BUDGET_MS + 3000;
    const helper = this.combineSaveHelper
      ? new ReplaySaveHelper(this.nativeHelper, this.filePath + ".lock", saveDeadline)
      : undefined;
    let batchKeys: PromiseSettledResult<Buffer>[] = [];
    try {
      checkPersistence(canContinue);
      const owned = records.map(record => ({ record, identity: identityOf(record) }));
      if (owned.some(item => !item.identity)) throw new Error("Saved record has no session key owner");
      const identities = owned.map(item => identityKey(item.identity!));
      if (new Set(identities).size !== identities.length) throw new Error("Duplicate saved session identity");
      // A current runtime supplies fresh visual replay even when older replay was unavailable.
      const opaque = [...this.encryptedRecords.values()].filter(row => isProcessAlive(row.pid) && !identities.includes(identityKey(row)));
      const alive = owned.filter(item => isProcessAlive(item.identity!.pid));
      if (alive.length + opaque.length > MAX_REGISTRY_SESSIONS) throw new RegistryLimitError();
      const deadline = Math.min(Date.now() + KEY_READ_BUDGET_MS, saveDeadline - REPLAY_COMMIT_RESERVE_MS);
      const batch = new Map<string, PromiseSettledResult<Buffer>>();
      if (helper) {
        // Do not ask the helper for keys already known to be unavailable or
        // for opaque, unchanged sessions outside the current save.
        const candidates = alive.map(item => item.identity!).filter(identity =>
          (this.failedKeys.get(identityKey(identity))?.retryAt ?? 0) <= Date.now());
        if (candidates.length && Date.now() < deadline) {
          try { batchKeys = await helper.readKeys(candidates, deadline); }
          catch (reason) { batchKeys = candidates.map(() => ({ status: "rejected", reason })); }
          candidates.forEach((identity, index) => batch.set(identityKey(identity), batchKeys[index]));
        }
      }
      const readKey: SessionRegistryKeyReader = async identity => {
        if (!helper) return readKeyBeforeDeadline(this.readKey, identity, deadline);
        const result = batch.get(identityKey(identity));
        if (!result) throw new SessionFailure("key", "timeout");
        if (result.status === "rejected") throw result.reason;
        return result.value;
      };
      const encrypted = await mapRegistryEntries(alive, async ({ record, identity }): Promise<PromiseSettledResult<EncryptedSession>> => {
        let key: Buffer | undefined;
        try {
          checkPersistence(canContinue);
          if (this.disposed) throw new Error("Registry disposed before saving");
          key = await this.keyFor(identity!, readKey);
          // A successful key obtained before the cutoff remains usable in
          // the commit phase, even when another broker exhausted the budget.
          checkPersistence(canContinue);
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
      if (encrypted.some(result => result.status === "rejected" && result.reason instanceof PersistenceDeferred)) return false;
      checkPersistence(canContinue);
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
        await this.writeRegistryRows(nextRows, canContinue, helper);
      } else await this.assertRegistryUnchanged(canContinue);
      this.writeRetry.retry();
      this.legacyRecords = this.legacyRecords.filter(entry => isProcessAlive(entry.terminal.runtime.pid));
      const retained = new Set([...rows, ...opaque].map(identityKey));
      for (const id of this.recordMetadata.keys()) if (!retained.has(id)) this.recordMetadata.delete(id);
      for (const id of this.failedKeys.keys()) if (!retained.has(id) && !identities.includes(id)) this.failedKeys.delete(id);
      const saved = new Set(alive.filter((_, index) => encrypted[index]?.status === "fulfilled").map(item => identityKey(item.identity!)));
      for (const id of this.unreadableReplay) if (!retained.has(id) || saved.has(id)) this.unreadableReplay.delete(id);
      this.encryptedRecords = new Map([...rows, ...opaque].map(row => [identityKey(row), row]));
      if (incomplete) {
        const failure = encrypted.find(result => result.status === "rejected" && result.reason instanceof SessionFailure);
        if (failure?.status === "rejected") {
          this.reportKeyFailure(failure.reason as SessionFailure);
        } else this.reportError("Some R Console sessions could not be saved. Their previous encrypted records have been retained where available; other sessions were saved successfully.");
      }
      if (!incomplete && !this.readFailure && !this.unreadableReplay.size) this.reportedErrors.clear();
      return !incomplete;
    } catch (error) {
      if (error instanceof PersistenceDeferred) return false;
      this.writeFailed(error instanceof RegistryLimitError ? new SessionFailure("save", "invalid") : error,
        "save");
      return false;
    } finally {
      for (const result of batchKeys) if (result.status === "fulfilled") result.value.fill(0);
      helper?.dispose();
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
  private readonly historical: PersistentSessionRegistry[];
  private readonly scope: string;
  private readonly registered = new Set<string>();
  private legacyFileRecords: ShutdownRecord[] = [];
  private readonly legacyCatalog = new Map<string, ShutdownRecord>();
  private readonly catalogRetry = new SessionRetryState();
  private catalogWrite: Promise<void> = Promise.resolve();
  private catalogDirty = false;
  private readonly legacyRuntimeRecords = new Map<string, ShutdownRecord>();
  private readonly pendingLegacyCleanup = new Set<string>();
  private readonly reportedErrors = new Set<string>();
  private reporting = true;
  private readonly registrationFailures = new Map<string, SessionFailure>();
  private readonly registrationReports = new Set<string>();
  discovery: Omit<SessionDiscovery, "records"> = { complete: false };
  private discoveryInFlight: Promise<PersistedConsoleRecord[]> | undefined;
  private runtimeRecords = new Map<string, PersistedConsoleRecord>();
  private queue: Promise<unknown> = Promise.resolve();
  private scheduledSave: { records?: PersistedConsoleRecord[]; runtimes: PersistedConsoleRecord[]; canContinue?: PersistenceCheck; result: Promise<boolean> } | undefined;
  private disposed = false;

  constructor(private readonly filePath: string, readKey: SessionRegistryKeyReader = readSessionRegistryKey,
    private readonly onError: (message: string) => void = () => {},
    readonly nativeHelper = path.resolve(__dirname, "../../../bundled/bin", process.platform === "win32" ? "R_CONSOLE_HOST.exe" : "R_CONSOLE_HOST"),
    private readonly reconnectStore: SessionReconnectStore = new RuntimeSessionReconnectStore(nativeHelper),
    private readonly discoveryState?: Pick<vscode.Memento, "get" | "update">,
    combineSaveHelper = false) {
    // Runtime discovery keeps the same workspace scope across protocol upgrades.
    this.scope = digest(path.resolve(filePath).replace(/-v\d+(?=\.json$)/, ""));
    try { this.mergeLegacyCatalog(discoveryState?.get<unknown>(LEGACY_DISCOVERY_KEY)); }
    catch (error) { this.catalogRetry.fail(error, "read").report(message => this.report(message)); }
    const codec: SessionRecordCodec = {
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
    };
    const create = (file: string) => new PersistentSessionRegistry(file, readKey, message => {
      if (!this.disposed && this.reporting) onError(message);
    }, nativeHelper, codec, combineSaveHelper);
    this.replay = create(filePath);
    const directory = path.dirname(filePath);
    this.historical = ["persistent-sessions.json", ...Array.from({ length: BACKEND_PROTOCOL_VERSION - 1 },
      (_, index) => `persistent-sessions-v${index + 1}.json`)]
      .map(name => path.join(directory, name)).filter(file => file !== filePath).map(create);
  }

  get legacySessions(): LegacyConsoleRecord[] {
    this.pruneLegacySessions();
    const entries = [...this.historical.flatMap(store => store.legacySessions), ...this.legacyFileRecords, ...this.legacyRuntimeRecords.values(), ...this.legacyCatalog.values()]
      .map(entry => shutdownRecord(entry, false))
      .filter((entry): entry is ShutdownRecord => entry !== undefined && isProcessAlive(entry.terminal.runtime.pid));
    return [...new Map(entries.map(entry => [identityKey(entry.terminal.runtime), entry])).values()];
  }

  get hasLegacyPersistence(): boolean {
    this.pruneLegacySessions();
    return this.pendingLegacyCleanup.size > 0 || this.historical.some(store => store.hasLegacyPersistence) || this.legacyFileRecords.length > 0 || this.legacyRuntimeRecords.size > 0 || this.legacyCatalog.size > 0;
  }

  get hasPendingCleanup(): boolean { return this.pendingLegacyCleanup.size > 0 || this.replay.hasPendingCleanup || this.historical.some(store => store.hasPendingCleanup); }
  get canSaveReplay(): boolean { return !this.disposed && !nativeHostLaunchPaused(this.nativeHelper) && this.replay.canSaveReplay; }
  get cleanupRetryable(): boolean { return this.replay.cleanupRetryable || this.historical.some(store => store.cleanupRetryable) || (!!this.catalogRetry.failure && this.catalogRetry.retryable); }
  get failure(): SessionFailure | undefined {
    this.pruneRegistrations();
    return this.replay.failure ?? this.historical.find(store => store.failure)?.failure ?? this.catalogRetry.failure ?? nativeHostLaunchFailure(this.nativeHelper) ?? this.registrationFailures.values().next().value;
  }

  retry(): void {
    this.replay.retry();
    for (const store of this.historical) store.retry();
    this.catalogRetry.retry();
    this.registrationFailures.clear();
    this.registrationReports.clear();
    this.reportedErrors.clear();
  }

  /** Called only after the user confirms shutdown of this historical identity. */
  async resolveLegacySession(entry: LegacyConsoleRecord): Promise<LegacyConsoleRecord> {
    const selected = shutdownRecord(entry);
    if (!selected || this.disposed) throw new Error("Invalid old session identity");
    const id = identityKey(selected.terminal.runtime);
    if (this.legacyRuntimeRecords.has(id)) return shutdownMetadata(selected);
    let records: ShutdownRecord[];
    try { records = await readHistoricalSessions(path.join(path.dirname(this.filePath), "persistent-sessions.json"), true); }
    catch (error) { throw sessionFailure(error, "read", error instanceof SyntaxError ? "invalid" : "file"); }
    const match = records.find(record => identityKey(record.terminal.runtime) === identityKey(selected.terminal.runtime)
      && record.terminal.runtime.port === selected.terminal.runtime.port
      && record.terminal.runtime.protocolVersion === selected.terminal.runtime.protocolVersion);
    if (!match) {
      throw new Error("The old session's shutdown credentials are unavailable or its saved identity has changed. Its manager entry has been kept.");
    }
    return match;
  }

  /** Confirmed-exit cleanup preserves survivors' ciphertext without saving snapshots. */
  cleanup(canContinue?: PersistenceCheck, retry = false): Promise<boolean> {
    const pending = this.queue.then(async () => {
      if (this.disposed) return false;
      if (retry) {
        this.replay.retryCleanup();
        for (const store of this.historical) store.retryCleanup();
        this.catalogRetry.retry();
      }
      await this.replay.prepare(canContinue);
      const complete = await this.replay.cleanup(canContinue);
      const historicalComplete = await this.cleanupHistorical(canContinue);
      await this.saveLegacyCatalog();
      this.legacyFileRecords = this.legacyFileRecords.filter(entry => isProcessAlive(entry.terminal.runtime.pid));
      return complete && historicalComplete;
    }).catch(error => { if (error instanceof PersistenceDeferred) return false; throw error; });
    this.queue = pending.catch(() => false);
    return pending;
  }

  forgetLegacySession(entry: LegacyConsoleRecord, reportErrors = true): Promise<boolean> {
    const pending = this.queue.then(async () => {
      this.reporting = reportErrors;
      try {
        const runtime = shutdownRecord(entry)?.terminal.runtime;
        if (this.disposed || !runtime || isProcessAlive(runtime.pid)) return false;
        let complete = true;
        for (const store of this.historical) {
          await store.prepare();
          if (!await store.forgetLegacySession(entry) && store.failure) complete = false;
        }
        const id = identityKey(runtime);
        if (complete) this.pendingLegacyCleanup.delete(id);
        this.legacyRuntimeRecords.delete(id);
        this.legacyCatalog.delete(id);
        this.legacyFileRecords = this.legacyFileRecords.filter(item => identityKey(item.terminal.runtime) !== id);
        await this.saveLegacyCatalog();
        return complete;
      } finally { this.reporting = true; }
    });
    this.queue = pending.catch(() => false);
    return pending;
  }

  /** Merge historical metadata; indexed entries survive unavailable credentials and replay. */
  async inspectLegacySessions(): Promise<LegacyConsoleRecord[]> {
    if (this.disposed) return [];
    await this.saveLegacyCatalog();
    this.pruneLegacySessions();
    let records: ShutdownRecord[];
    try { records = await readHistoricalSessions(path.join(path.dirname(this.filePath), "persistent-sessions.json")); }
    catch (error) {
      if (!this.legacyCatalog.size) throw error;
      this.discovery = { complete: false, failure: sessionFailure(error, "read") };
      return this.legacySessions;
    }
    if (this.disposed) return [];
    this.legacyFileRecords = records;
    for (const entry of records) {
      const id = identityKey(entry.terminal.runtime);
      if (entry.terminal.runtime.protocolVersion < 4 && isProcessAlive(entry.terminal.runtime.pid) && (this.legacyCatalog.has(id) || this.legacyCatalog.size < MAX_REGISTRY_SESSIONS)) {
        this.legacyCatalog.set(id, entry);
      }
    }
    await this.saveLegacyCatalog();
    return this.legacySessions;
  }

  private saveLegacyCatalog(): Promise<void> {
    const pending = this.catalogWrite.then(async () => {
      if (this.disposed || !this.discoveryState || !this.catalogRetry.allowed) return;
      try {
        this.pruneLegacySessions();
        const saved = this.discoveryState.get<unknown>(LEGACY_DISCOVERY_KEY);
        this.mergeLegacyCatalog(saved);
        const entries = [...this.legacyCatalog.values()];
        const value = entries.length ? entries : undefined;
        if (this.catalogDirty || JSON.stringify(saved) !== JSON.stringify(value)) {
          this.catalogDirty = true;
          await this.discoveryState.update(LEGACY_DISCOVERY_KEY, value);
          this.catalogDirty = false;
        }
        this.catalogRetry.retry();
      } catch (error) {
        const failure = this.catalogRetry.fail(error, "save");
        failure.report(message => this.report(message), this.catalogRetry.retryable);
      }
    });
    this.catalogWrite = pending;
    return pending;
  }

  private mergeLegacyCatalog(value: unknown): void {
    if (!Array.isArray(value) || value.length > MAX_REGISTRY_SESSIONS) return;
    for (const item of value) {
      const entry = shutdownRecord(item, false);
      if (!entry || entry.terminal.runtime.protocolVersion >= 4 || !isProcessAlive(entry.terminal.runtime.pid)) continue;
      const id = identityKey(entry.terminal.runtime);
      if (!this.legacyCatalog.has(id) && this.legacyCatalog.size < MAX_REGISTRY_SESSIONS) this.legacyCatalog.set(id, entry);
    }
  }

  private async cleanupHistorical(canContinue?: PersistenceCheck): Promise<boolean> {
    this.pruneLegacySessions();
    const pending = [...this.pendingLegacyCleanup];
    let complete = true;
    for (const store of this.historical) {
      await store.prepare(canContinue);
      if (!await store.cleanup(canContinue) && store.failure) complete = false;
      checkPersistence(canContinue);
    }
    if (complete) for (const id of pending) this.pendingLegacyCleanup.delete(id);
    return complete;
  }

  private pruneLegacySessions(): void {
    for (const [id, entry] of this.legacyCatalog) {
      if (!isProcessAlive(entry.terminal.runtime.pid)) this.legacyCatalog.delete(id);
    }
    for (const [id, entry] of this.legacyRuntimeRecords) {
      if (!isProcessAlive(entry.terminal.runtime.pid)) {
        this.pendingLegacyCleanup.add(id);
        this.legacyRuntimeRecords.delete(id);
      }
    }
  }

  /** Activation and manager requests share a pending metadata-only discovery pass. */
  discover(): Promise<PersistedConsoleRecord[]> {
    if (!this.discoveryInFlight) {
      this.discoveryInFlight = this.discoverInternal().finally(() => { this.discoveryInFlight = undefined; });
    }
    return this.discoveryInFlight;
  }

  private async discoverInternal(): Promise<PersistedConsoleRecord[]> {
    if (this.disposed) return [];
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
        let restored = await this.replay.load(identity);
        // Pre-versioned encrypted files remain a read-only fallback for selected replay.
        if (!restored.length && !this.replay.failure) {
          const original = this.historical.find(store => path.basename(store.filePath) === "persistent-sessions.json");
          if (original) restored = await original.load(identity);
        }
        return restored.find(record => identityKey(identityOf(record)!) === identityKey(identity)) ?? entry;
      } finally { this.runtimeRecords.clear(); }
    });
    this.queue = pending.catch(() => {});
    return pending;
  }

  save(sessions: PersistedConsoleRecord[], canContinue?: PersistenceCheck): Promise<boolean> {
    if (this.disposed) return Promise.resolve(false);
    if (canContinue && (!canContinue() || !this.canSaveReplay)) return Promise.resolve(false);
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
      if (this.scheduledSave.canContinue) this.scheduledSave.canContinue = canContinue;
      return this.scheduledSave.result;
    }
    const batch = { records, runtimes, canContinue, result: Promise.resolve(false) };
    const pending = this.queue.then(async () => {
      if (this.scheduledSave === batch) this.scheduledSave = undefined;
      if (this.disposed) return false;
      checkPersistence(batch.canContinue);
      this.pruneRegistrations();
      await this.replay.prepare(batch.canContinue);
      await this.replay.cleanup(batch.canContinue);
      const historicalComplete = await this.cleanupHistorical(batch.canContinue);
      await this.saveLegacyCatalog();
      const failures: SessionFailure[] = [];
      let complete = true;
      const deadline = Math.min(Date.now() + KEY_READ_BUDGET_MS, (batch.canContinue?.deadline ?? Infinity) - REPLAY_COMMIT_RESERVE_MS);
      await mapRegistryEntries(batch.runtimes, async entry => {
        const identity = identityOf(entry)!;
        const id = identityKey(identity);
        if (!isProcessAlive(identity.pid) || this.registered.has(id)) return;
        try {
          if (this.registrationFailures.has(id)) throw this.registrationFailures.get(id);
          checkPersistence(batch.canContinue);
          if (this.disposed || Date.now() >= deadline) throw new Error("Runtime registration budget exhausted");
          await this.registerRuntime(entry.terminal.runtime, entry.terminal.options);
        } catch (error) {
          complete = false;
          failures.push(sessionFailure(error, "registration"));
        }
      });
      if (this.disposed) return false;
      checkPersistence(batch.canContinue);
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
      }), batch.canContinue);
      this.legacyFileRecords = this.legacyFileRecords.filter(entry => isProcessAlive(entry.terminal.runtime.pid));
      return complete && replaySaved && historicalComplete;
    }).catch(error => { if (error instanceof PersistenceDeferred) return false; throw error; });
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
    this.legacyCatalog.clear();
    for (const store of this.historical) store.dispose();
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

