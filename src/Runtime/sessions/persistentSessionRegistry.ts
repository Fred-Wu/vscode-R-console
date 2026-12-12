import { createHash, randomUUID } from "crypto";
import { isUtf8 } from "buffer";
import * as fs from "fs";
import * as path from "path";
import * as os from "os";
import type * as vscode from "vscode";
import type { PersistedRTerminalState, PersistedRTerminalOptions } from "../../Terminal/rTerminal";
import type { RuntimeSessionReconnectInfo } from "../backend/runtimeBackend";
import { ReplayFileStore, type ReplayCodec, type ReplayLoadKeyReader } from "./replayFileStore";
import { type ReplaySaveCheck } from "./replayLifecycle";
import { RuntimeSessionReconnectStore, type SessionReconnectStore, type SessionDiscovery } from "./sessionReconnectStore";
import { BACKEND_PROTOCOL_VERSION } from "../backend/backendProtocol";
import { isSessionRegistryIdentity, readSessionRegistryKey, type SessionRegistryIdentity, type SessionRegistryKeyReader } from "./sessionRegistryKey";
import { nativeHostLaunchFailure, SessionFailure, sessionFailure, SessionRetryState } from "./sessionFailure";
import { WindowsRuntimeSelection, type PreparedSessionAttachment } from "./windowsRuntimeSelection";
import { HistoricalRuntimeIndex, registryRevision } from "./historicalRuntimeIndex";

// Only pre-broker sessions need a durable discovery fallback.
const LEGACY_DISCOVERY_KEY = "rConsole.incompatibleSessions";
const REGISTRY_FORMAT = "r-console-session-records";
const MAX_REGISTRY_BYTES = 64 * 1024 * 1024;
const MAX_REGISTRY_SESSIONS = 256;
class RegistryLimitError extends Error {}
class PersistenceDeferred extends Error {}
type PersistenceCheck = ReplaySaveCheck;
function checkPersistence(canContinue?: PersistenceCheck): void {
  if (canContinue && !canContinue()) throw new PersistenceDeferred();
}

async function readRegistryFile(file: string, canContinue?: PersistenceCheck): Promise<{ text: string; revision: string } | undefined> {
  let handle: fs.promises.FileHandle;
  try { handle = await fs.promises.open(file, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return; throw error; }
  try {
    const stat = await handle.stat({ bigint: true });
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
    const revision = registryRevision(stat);
    if (registryRevision(await fs.promises.stat(file, { bigint: true })) !== revision) throw new SessionFailure("read", "changed");
    const bytes = Buffer.concat(chunks, size);
    if (!isUtf8(bytes)) throw new RegistryLimitError();
    return { text: bytes.toString("utf8"), revision };
  } finally { await handle.close(); }
}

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
    runtime: { sessionId: string; pid?: number; port: number; protocolVersion: number; authToken?: string };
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

function shutdownIdentity(runtime: ShutdownRecord["terminal"]["runtime"]): string {
  return `${identityKey(runtime)}:${runtime.port}:${runtime.protocolVersion}`;
}

function shutdownRecord(value: unknown, credentials = true): ShutdownRecord | undefined {
  if (!isObjectRecord(value) || !isObjectRecord(value.terminal)) return;
  const { runtime, ui } = value.terminal;
  if (!isObjectRecord(runtime)) return;
  const version = runtime.protocolVersion;
  // Protocol 3 was an unreleased intermediate backend connection version.
  if (!isPositiveInteger(version) || version < 2 || version === 3 || version >= BACKEND_PROTOCOL_VERSION) return;
  const credentialsValid = runtime.authToken === undefined ||
    (typeof runtime.authToken === "string" && /^[0-9a-f]{64}$/.test(runtime.authToken));
  const identity = { sessionId: runtime.sessionId, pid: runtime.pid ?? ui?.backendChildPid };
  if ((credentials && !credentialsValid) || !isSessionRegistryIdentity(identity) ||
      !isPositiveInteger(runtime.port) || runtime.port > 65535) return;
  const cwd = isObjectRecord(value.terminal.options) && typeof value.terminal.options.cwd === "string"
    ? value.terminal.options.cwd : undefined;
  return { ...(typeof value.terminalName === "string" ? { terminalName: value.terminalName } : {}),
    terminal: { ...(cwd !== undefined ? { options: { cwd } } : {}),
      runtime: { ...identity, port: runtime.port, protocolVersion: version,
        ...(credentials && runtime.authToken !== undefined ? { authToken: runtime.authToken } : {}) } } };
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

/** Historical files stay intact until every recorded runtime has ended. */
export class PersistentSessionRegistry {
  private inspected?: {
    index: HistoricalRuntimeIndex;
    records: ShutdownRecord[];
    plaintext?: { identities: (SessionRegistryIdentity | undefined)[]; digest: string };
  };
  private inspecting?: Promise<ShutdownRecord[]>;
  private legacyRecords: ShutdownRecord[] = [];
  private identities: (SessionRegistryIdentity | undefined)[] = [];
  private originalDigest: string | undefined;
  private initialized = false;
  private disposed = false;
  private queue: Promise<unknown> = Promise.resolve();
  private readonly cleanupRetry = new SessionRetryState();
  private cleanupPending = false;
  private readFailure: SessionFailure | undefined;

  constructor(readonly filePath: string, private readonly onError: (message: string) => void = () => {}) {}

  get legacySessions(): LegacyConsoleRecord[] {
    return this.legacyRecords.filter(entry => isProcessAlive(entry.terminal.runtime.pid));
  }
  get hasLegacyPersistence(): boolean { return this.originalDigest !== undefined; }
  get hasPendingCleanup(): boolean { return this.cleanupPending; }
  get cleanupRetryable(): boolean { return !!this.readFailure || (this.cleanupPending && this.cleanupRetry.retryable); }
  get failure(): SessionFailure | undefined { return this.cleanupRetry.failure ?? this.readFailure; }

  retry(): void {
    this.cleanupRetry.retry();
    this.initialized = false;
    this.readFailure = undefined;
  }

  prepare(canContinue?: PersistenceCheck): Promise<void> {
    const pending = this.queue.then(() => this.loadInternal(canContinue));
    this.queue = pending.catch(() => {});
    return pending;
  }

  /** Discovery reads the shared document once and keeps only metadata and byte offsets. */
  inspectShutdownRecords(): Promise<ShutdownRecord[]> {
    return this.inspecting ??= this.inspectShutdownFile().finally(() => { this.inspecting = undefined; });
  }

  private async inspectShutdownFile(): Promise<ShutdownRecord[]> {
    const cached = this.inspected;
    if (cached && await cached.index.isCurrent()) return cached.records;
    this.inspected = undefined;
    const original = await readRegistryFile(this.filePath);
    if (!original) return [];
    const parsed: unknown = JSON.parse(original.text);
    if (!isObjectRecord(parsed) || !Array.isArray(parsed.sessions) || parsed.sessions.length > MAX_REGISTRY_SESSIONS) {
      throw new RegistryLimitError();
    }
    if (this.disposed) return [];
    const plaintext = !Object.hasOwn(parsed, "format");
    const records = plaintext ? parsed.sessions.map(row => shutdownRecord(row, false)) : [];
    const visible = records.filter((record): record is ShutdownRecord => record !== undefined);
    const identities = plaintext ? parsed.sessions.map(row => {
      const record = shutdownRecord(row);
      return record && shutdownIdentity(record.terminal.runtime);
    }) : [];
    const index = new HistoricalRuntimeIndex(this.filePath, original.revision, original.text, identities);
    this.inspected = { index, records: visible,
      plaintext: plaintext ? { identities: parsed.sessions.map(identityOf), digest: digest(original.text) } : undefined };
    return visible;
  }

  async readShutdownRecord(selected: ShutdownRecord): Promise<ShutdownRecord | undefined> {
    const expected = selected.terminal.runtime;
    if (!this.inspected || this.inspecting) await this.inspectShutdownRecords();
    const id = shutdownIdentity(expected);
    let runtime: unknown;
    try { runtime = await this.inspected?.index.read(id); }
    catch (error) {
      if (!(error instanceof SessionFailure && error.stage === "changed")) throw error;
      await this.inspectShutdownRecords();
      runtime = await this.inspected?.index.read(id);
    }
    if (!isObjectRecord(runtime) || this.disposed) return;
    const match = shutdownRecord({ ...selected, terminal: { ...selected.terminal, runtime, ui: { backendChildPid: expected.pid } } });
    if (match && shutdownIdentity(match.terminal.runtime) === id) return match;
  }

  private async loadInternal(canContinue?: PersistenceCheck): Promise<void> {
    if (this.disposed || this.initialized) return;
    this.initialized = true;
    try {
      const cached = this.inspected;
      if (cached?.plaintext && await cached.index.isCurrent()) {
        this.identities = cached.plaintext.identities;
        this.legacyRecords = cached.records;
        this.originalDigest = cached.plaintext.digest;
        this.readFailure = undefined;
        return;
      }
      const original = await readRegistryFile(this.filePath, canContinue);
      if (original === undefined) { this.originalDigest = undefined; this.identities = []; this.legacyRecords = []; return; }
      const parsed: unknown = JSON.parse(original.text);
      if (!isObjectRecord(parsed) || !Array.isArray(parsed.sessions) || parsed.sessions.length > MAX_REGISTRY_SESSIONS) {
        throw new RegistryLimitError();
      }
      if (Object.hasOwn(parsed, "format")) {
        if (parsed.format !== REGISTRY_FORMAT || parsed.version !== 1) throw new Error("Unsupported historical registry");
        const seen = new Set<string>();
        this.identities = parsed.sessions.map((row: unknown) => {
          if (!isObjectRecord(row)) throw new Error("Invalid historical record");
          base64(row.iv, 12); base64(row.tag, 16); base64(row.ciphertext);
          if (!isSessionRegistryIdentity(row) || seen.has(identityKey(row))) throw new Error("Invalid historical identity");
          seen.add(identityKey(row));
          return { sessionId: row.sessionId, pid: row.pid };
        });
        this.legacyRecords = [];
      } else {
        this.identities = parsed.sessions.map(identityOf);
        this.legacyRecords = parsed.sessions.map((row: unknown) => shutdownRecord(row, false))
          .filter((entry: ShutdownRecord | undefined): entry is ShutdownRecord => entry !== undefined);
      }
      this.originalDigest = digest(original.text);
      this.readFailure = undefined;
    } catch (error) {
      if (error instanceof PersistenceDeferred) { this.initialized = false; throw error; }
      this.readFailure = sessionFailure(error, "read", "invalid");
      this.readFailure.report(this.onError);
    }
  }

  cleanup(canContinue?: PersistenceCheck): Promise<boolean> {
    const pending = this.queue.then(async () => {
      await this.loadInternal(canContinue);
      if (this.disposed || this.readFailure || !this.cleanupRetry.allowed) return false;
      try {
        checkPersistence(canContinue);
        for (const entry of this.legacyRecords) {
          if (entry.terminal.runtime.protocolVersion !== 2 || isProcessAlive(entry.terminal.runtime.pid)) continue;
          const bootstrap = path.join(os.tmpdir(), "r-console-session-" + entry.terminal.runtime.sessionId + ".json");
          try { await fs.promises.unlink(bootstrap); }
          catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
        }
        const allEnded = () => this.identities.every(identity => identity !== undefined && !isProcessAlive(identity.pid));
        if (this.originalDigest !== undefined && allEnded()) {
          const current = await readRegistryFile(this.filePath, canContinue);
          if (current !== undefined) {
            if (digest(current.text) !== this.originalDigest) throw new SessionFailure("cleanup", "changed");
            checkPersistence(canContinue);
            if (!allEnded()) return true;
            try { await fs.promises.unlink(this.filePath); }
            catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
          }
          this.originalDigest = undefined;
          this.identities = [];
          this.legacyRecords = [];
        }
        this.cleanupRetry.retry();
        this.cleanupPending = false;
        return true;
      } catch (error) {
        if (error instanceof PersistenceDeferred) return false;
        this.cleanupPending = true;
        const failure = this.cleanupRetry.fail(error, "cleanup");
        failure.report(this.onError, this.cleanupRetry.retryable);
        return false;
      }
    });
    this.queue = pending.catch(() => false);
    return pending;
  }

  forgetLegacySession(entry: LegacyConsoleRecord): Promise<boolean> {
    const selected = shutdownRecord(entry);
    if (!selected || isProcessAlive(selected.terminal.runtime.pid)) return Promise.resolve(false);
    return this.cleanup();
  }

  dispose(): void { this.disposed = true; this.inspected = undefined; }
}

/** The independent record contains only non-secret session identity and the options
 * needed to reopen the original runtime. A fresh view waits for live prompt state. */
function runtimeOnlyRecord(value: unknown): PersistedConsoleRecord | undefined {
  if (!isObjectRecord(value) || !isObjectRecord(value.terminal)) return;
  const identity = identityOf(value);
  const { runtime, options } = value.terminal;
  if (!identity || !isRuntimeSessionReconnectInfo(runtime) || !isPersistedRTerminalOptions(options)) return;
  return {
    terminal: runtimeOnlyTerminal({
      runtime: { ...identity, port: runtime.port, protocolVersion: runtime.protocolVersion },
      options: { rPath: options.rPath, rArgs: [...options.rArgs], bracketedPaste: options.bracketedPaste,
        ...(options.cwd !== undefined ? { cwd: options.cwd } : {}) },
    }),
    location: { kind: "panel" },
    runtimeOnly: true,
  };
}

export function runtimeOnlyTerminal(metadata: Pick<PersistedRTerminalState, "runtime" | "options">): PersistedRTerminalState {
  return { ...metadata, ui: {
    replay: { lines: [], finalRow: 0, cursorRow: 0, cursorCol: 0 },
    replayColumns: 80, replayRows: 24, mode: "starting", promptReady: false, promptKind: "main",
    promptVisible: false, replyPromptText: "", pendingPromptToken: false, pendingInitialPromptGap: false,
    lastWriteEndedWithNewline: true, hasReceivedOutput: false, backendChildPid: metadata.runtime.pid,
  } };
}

/** Reconnect data belongs to the live runtime; each replay file contains only optional UI state. */
export class PersistentSessionStorage {
  private readonly replay: ReplayFileStore;
  private readonly unversioned: PersistentSessionRegistry;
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
  discovery: Omit<SessionDiscovery, "records"> = { complete: false };
  private discoveryInFlight: Promise<PersistedConsoleRecord[]> | undefined;
  private queue: Promise<unknown> = Promise.resolve();
  private disposed = false;

  constructor(filePath: string, readKey: SessionRegistryKeyReader = readSessionRegistryKey,
    private readonly onError: (message: string) => void = () => {},
    readonly nativeHelper = path.resolve(__dirname, "../../../bundled/bin", process.platform === "win32" ? "R_CONSOLE_HOST.exe" : "R_CONSOLE_HOST"),
    private readonly reconnectStore: SessionReconnectStore = new RuntimeSessionReconnectStore(nativeHelper),
    private readonly discoveryState?: Pick<vscode.Memento, "get" | "update">,
    useKeyHelper = false) {
    // Runtime discovery keeps the same workspace scope across protocol upgrades.
    this.scope = digest(path.resolve(filePath).replace(/-v\d+(?=\.json$)/, ""));
    try { this.mergeLegacyCatalog(discoveryState?.get<unknown>(LEGACY_DISCOVERY_KEY)); }
    catch (error) { this.catalogRetry.fail(error, "read").report(message => this.report(message)); }
    const codec: ReplayCodec = {
      encode: record => {
        if (!isPersistedConsoleRecord(record)) throw new Error("Invalid console replay");
        const identity = identityOf(record);
        if (!identity || !this.registered.has(identityKey(identity))) throw new Error("Session registration unavailable in runtime");
        return { terminal: { runtime: identity, ui: withoutUnsubmittedInput(record).terminal.ui },
          location: record.location, terminalName: record.terminalName };
      },
      decode: (record, entry) => {
        const identity = identityOf(record);
        if (!identity || identity.sessionId !== entry.terminal.runtime.sessionId || identity.pid !== entry.terminal.runtime.pid) {
          throw new Error("Replay identity mismatch");
        }
        if (!isObjectRecord(record) || !isObjectRecord(record.terminal)) throw new Error("Invalid console replay");
        const restored = { terminal: { ...entry.terminal, ui: record.terminal.ui },
          location: record.location, terminalName: record.terminalName };
        if (!isPersistedConsoleRecord(restored)) throw new Error("Invalid console replay");
        return withoutUnsubmittedInput(restored);
      },
    };
    const create = (file: string) => new PersistentSessionRegistry(file, message => {
      if (!this.disposed && this.reporting) onError(message);
    });
    this.replay = new ReplayFileStore(path.dirname(filePath), this.scope, readKey, message => this.report(message), codec, useKeyHelper ? nativeHelper : undefined);
    const directory = path.dirname(filePath);
    this.unversioned = create(path.join(directory, "persistent-sessions.json"));
    this.historical = [this.unversioned, ...Array.from({ length: BACKEND_PROTOCOL_VERSION },
      (_, index) => create(path.join(directory, `persistent-sessions-v${index + 1}.json`)))];
  }

  get isDisposed(): boolean { return this.disposed; }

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
  get cleanupRetryable(): boolean { return this.replay.hasPendingCleanup || this.historical.some(store => store.cleanupRetryable) || (!!this.catalogRetry.failure && this.catalogRetry.retryable); }
  get failure(): SessionFailure | undefined {
    this.pruneRegistrations();
    return this.replay.failure ?? this.historical.find(store => store.failure)?.failure ?? this.catalogRetry.failure ?? nativeHostLaunchFailure(this.nativeHelper) ?? this.registrationFailures.values().next().value;
  }

  retryCleanup(): void {
    for (const store of this.historical) store.retry();
    this.catalogRetry.retry();
  }

  retryRegistration(entry: PersistedConsoleRecord): void {
    const identity = identityOf(entry);
    if (identity) this.registrationFailures.delete(identityKey(identity));
  }

  /** Called only after the user confirms shutdown of this historical identity. */
  async resolveLegacySession(entry: LegacyConsoleRecord): Promise<LegacyConsoleRecord> {
    const selected = shutdownRecord(entry);
    if (!selected || this.disposed) throw new Error("Invalid old session identity");
    const id = identityKey(selected.terminal.runtime);
    if (this.legacyRuntimeRecords.has(id)) return shutdownMetadata(selected);
    try {
      const match = await this.unversioned.readShutdownRecord(selected);
      if (match) return match;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw sessionFailure(error, "read", error instanceof SyntaxError ? "invalid" : "file");
    }
    throw new Error("The old session's shutdown credentials are unavailable or its saved identity has changed. Refresh in Manage Persistent Sessions to retry.");
  }

  /** Confirmed-exit cleanup preserves survivors' ciphertext without saving snapshots. */
  cleanup(canContinue?: PersistenceCheck, retry = false): Promise<boolean> {
    const pending = this.queue.then(async () => {
      if (this.disposed) return false;
      if (retry) this.retryCleanup();
      const complete = await this.replay.cleanup();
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
        let complete = await this.replay.removeEndedSession(runtime);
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
    try { records = await this.unversioned.inspectShutdownRecords(); }
    catch (error) {
      if (!this.legacyCatalog.size) throw error;
      this.discovery = { complete: false, failure: sessionFailure(error, "read") };
      return this.legacySessions;
    }
    if (this.disposed) return [];
    this.legacyFileRecords = records;
    for (const entry of records) {
      const id = identityKey(entry.terminal.runtime);
      if (entry.terminal.runtime.protocolVersion === 2 && isProcessAlive(entry.terminal.runtime.pid) && (this.legacyCatalog.has(id) || this.legacyCatalog.size < MAX_REGISTRY_SESSIONS)) {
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
      if (!entry || entry.terminal.runtime.protocolVersion !== 2 || !isProcessAlive(entry.terminal.runtime.pid)) continue;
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
  async restoreReplay(entry: PersistedConsoleRecord, readKey?: ReplayLoadKeyReader, signal?: AbortSignal): Promise<PersistedConsoleRecord> {
    if (this.disposed) return entry;
    entry = runtimeOnlyRecord(entry) ?? entry;
    const identity = identityOf(entry);
    if (!identity || !this.registered.has(identityKey(identity))) return entry;
    return await this.replay.load(identity, entry, readKey, signal) ?? entry;
  }

  runtimeSelection(mode: "attach" | "shutdown"): WindowsRuntimeSelection {
    return new WindowsRuntimeSelection(this.nativeHelper, mode);
  }

  async prepareReattachment(entry: PersistedConsoleRecord, isCurrent?: () => boolean,
    selection = this.runtimeSelection("attach"), signal?: AbortSignal):
    Promise<{ entry: PersistedConsoleRecord; connection: PreparedSessionAttachment }> {
    const current = () => !this.disposed && !signal?.aborted && isCurrent?.() !== false;
    if (!current()) throw new DOMException("Session reattachment cancelled", "AbortError");
    const identity = identityOf(entry);
    if (!identity || !this.registered.has(identityKey(identity))) throw new Error("Runtime discovery required for reattachment");
    const connection = await selection.prepare(identity, signal, async (read, replaySignal) => {
      const restored = await this.restoreReplay(entry, () => current() ? read() : Promise.resolve(undefined), replaySignal);
      if (current() && !replaySignal?.aborted) entry = restored;
    });
    if (!current()) {
      connection.credential.fill(0);
      connection.release();
      throw new DOMException("Session reattachment cancelled", "AbortError");
    }
    return { entry, connection };
  }

  beginClose(entry: PersistedConsoleRecord): () => void {
    const identity = identityOf(entry);
    return identity ? this.replay.beginClose(identity) : () => {};
  }

  async removeEndedSession(entry: PersistedConsoleRecord): Promise<void> {
    const identity = identityOf(entry);
    if (!identity || this.disposed) return;
    if (await this.replay.removeEndedSession(identity)) {
      this.registered.delete(identityKey(identity));
      this.registrationFailures.delete(identityKey(identity));
    }
  }

  async clearReplay(entry: PersistedConsoleRecord): Promise<void> {
    const identity = identityOf(entry);
    if (identity) {
      try { await this.replay.clear(identity); }
      catch (error) { this.report(sessionFailure(error, "cleanup").message); }
    }
  }

  async save(sessions: PersistedConsoleRecord[], canContinue?: PersistenceCheck): Promise<boolean> {
    if (this.disposed || (canContinue && !canContinue())) return false;
    sessions = sessions.filter(entry => !entry.runtimeOnly);
    if (sessions.length > MAX_REGISTRY_SESSIONS) {
      this.report("R Console cannot save that many replay files in one batch.");
      return false;
    }
    const eligible = new Map<string, PersistedConsoleRecord>();
    const seen = new Set<string>();
    for (const entry of sessions) {
      const identity = identityOf(entry);
      const id = identity && identityKey(identity);
      if (!id || seen.has(id) || !isPersistedConsoleRecord(entry)) {
        if (id) eligible.delete(id);
        this.report("R Console cannot save invalid, duplicate or credential-bearing replay.");
      } else if (!this.registered.has(id)) {
        this.report("R Console cannot save replay for an unregistered runtime.");
      } else {
        eligible.set(id, entry);
      }
      if (id) seen.add(id);
    }
    const saved = await this.replay.save([...eligible.values()], canContinue);
    return saved && eligible.size === sessions.length;
  }

  private pruneRegistrations(): void {
    for (const id of new Set([...this.registered, ...this.registrationFailures.keys()])) {
      if (isProcessAlive(Number(id.slice(id.lastIndexOf(":") + 1)))) continue;
      this.registered.delete(id);
      this.registrationFailures.delete(id);
    }
  }

  /** Register a new runtime independently of discovery and the replay save queue. */
  async registerRuntime(runtime: RuntimeSessionReconnectInfo, options: PersistedRTerminalOptions, deadline?: number): Promise<RuntimeSessionReconnectInfo | void> {
    if (this.disposed) throw new Error("Session registration storage has been disposed");
    const entry = runtimeOnlyRecord({ terminal: { runtime, options } });
    if (!entry) throw new Error("Invalid runtime registration");
    const identity = identityOf(entry)!;
    const id = identityKey(identity);
    if (this.registered.has(id)) return;
    const previous = this.registrationFailures.get(id);
    if (previous && !previous.runtimeRetryable) throw previous;
    let replayCreation: Promise<void> | undefined;
    const registered = () => {
      if (this.disposed || this.registered.has(id)) return;
      this.registrationFailures.delete(id);
      this.registered.add(id);
      replayCreation = this.replay.create(identity);
    };
    try {
      const connection = await this.reconnectStore.save(identity, this.scope, { terminal: {
        runtime: entry.terminal.runtime, options: entry.terminal.options,
      } }, registered, deadline);
      if (this.disposed) throw new Error("Session registration storage has been disposed");
      registered();
      return connection;
    } catch (error) {
      const failure = sessionFailure(error, "registration");
      if (!this.registered.has(id)) this.registrationFailures.set(id, failure);
      throw failure;
    } finally { await replayCreation; }
  }

  private report(message: string): void {
    if (this.disposed || !this.reporting || this.reportedErrors.has(message)) return;
    this.reportedErrors.add(message);
    try { this.onError(message); } catch {}
  }

  dispose(): void {
    this.disposed = true;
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
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

function isObjectRecord(value: unknown): value is Record<string, any> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}
