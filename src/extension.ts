import { SessionAttachment, type AttachmentResult } from "./Runtime/sessions/sessionAttachment";
import * as vscode from "vscode";
import * as fs from "fs";
import * as path from "path";
import { disposeConsoleLspOutputChannel } from "./Language/consoleLspClient";
import { disposeHistoryWorker } from "./Terminal/history";
import {
  RTerminal,
  resolveRTerminalOptions,
} from "./Terminal/rTerminal";
import {
  createRuntimeBackend,
  isDefaultRuntimeTerminalName,
} from "./Terminal/rTerminal/runtime";
import { disposeVscodeRIntegrationForRuntimeSession } from "./Runtime/VSCR";
import {
  getPlatformRPathConfigEntry,
} from "./Terminal/rTerminal/options";
import {
  PersistentSessionStorage,
  getPersistentSessionRegistryPath,
  getPersistedRuntimePid,
  hasLivePersistedRuntime,
  isProcessAlive,
  type LegacyConsoleRecord,
  type PersistedConsoleRecord,
  type TerminalContext,
} from "./Runtime/sessions/persistentSessionRegistry";
import { manageLegacySessions, closeLegacyConsoleView, closeSelectedLegacySession } from "./Terminal/rTerminal/legacySessionNotice";
import { readSessionRegistryKey } from "./Runtime/sessions/sessionRegistryKey";
import { getBundledRustSidecarPath } from "./Runtime/backend/runtimeBackend";
import { retryNativeHost, sessionFailure } from "./Runtime/sessions/sessionFailure";

type ConsoleRecord = {
  rTerminal: RTerminal;
  location: TerminalContext;
  terminal?: vscode.Terminal;
  terminalName?: string;
  pid?: number;
  pidSubscription: vscode.Disposable;
  sessionId?: string;
};

type ManagedPersistentSession = {
  incompatible?: false;
  sessionId: string;
  entry: PersistedConsoleRecord;
  attachedRecord?: ConsoleRecord;
  pid?: number;
  attached: boolean;
};

type ManagedLegacySession = {
  incompatible: true;
  sessionId: string;
  entry: LegacyConsoleRecord;
  pid?: number;
  attached: false;
};
type ManagedSession = ManagedPersistentSession | ManagedLegacySession;
const isCompatibleSession = (session: ManagedSession): session is ManagedPersistentSession => !session.incompatible;

type ManageAction = vscode.QuickPickItem & {
  action: "attach" | "attachAll" | "detach" | "detachAll" | "close" | "closeAll" | "refresh" | "retryPersistence";
};

type ManagedSessionPick<T extends ManagedSession> = vscode.QuickPickItem & {
  session: T;
};

const terminalToRecord: Map<vscode.Terminal, ConsoleRecord> = new Map();
const rTerminalToRecord: Map<RTerminal, ConsoleRecord> = new Map();
const pidToRecord: Map<number, ConsoleRecord> = new Map();
const editorTabToRecord: Map<vscode.Tab, ConsoleRecord> = new Map();
const persistentSessionRecords: Map<string, PersistedConsoleRecord> = new Map();
const attachmentFailures = new Map<string, Extract<AttachmentResult, { status: "failed" }>>();
const attachmentOperations = new Map<string, Promise<AttachmentResult>>();
type RecoveryReview = { action: "retry" | "close"; sessionIds: string[] };
const pendingTerminalCleanups = new Set<Promise<void>>();
const closeConfirmationInProgress = new WeakSet<ConsoleRecord>();
const ignoredTerminalCloseEvents = new WeakSet<vscode.Terminal>();
const R_CONSOLE_PID_LABEL_PATTERN = /^R Console \((\d+)\)$/;
const R_CONSOLE_ACTIVE_CONTEXT = "rConsole.consoleActive";
const PERSIST_DEBOUNCE_MS = 250;
const PERSIST_HEARTBEAT_MS = 5000;
let extensionBaseUri: vscode.Uri | undefined;
let persistentRegistry: PersistentSessionStorage | undefined;
let persistDebounceTimer: NodeJS.Timeout | undefined;
let persistHeartbeatTimer: NodeJS.Timeout | undefined;
let extensionHostDeactivating = false;
let persistentCleanupRequested = false;
let automaticPersistenceInProgress = false;
let persistenceGeneration = 0;
let savedPersistenceGeneration = -1;
let savedPersistenceRevisions = new WeakMap<RTerminal, number>();

function trackTerminalCleanup(cleanup: Promise<void>): void {
  pendingTerminalCleanups.add(cleanup);
  void cleanup.then(
    () => pendingTerminalCleanups.delete(cleanup),
    () => pendingTerminalCleanups.delete(cleanup)
  );
}

function isVirtualWorkspace(): boolean {
  const folders = vscode.workspace.workspaceFolders;
  return Boolean(folders && folders.length > 0 && folders.every((folder) => folder.uri.scheme !== "file"));
}

function refreshTerminalAppearance(): void {
  for (const record of new Set(rTerminalToRecord.values())) {
    record.rTerminal.refreshAppearance();
  }
}

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  extensionHostDeactivating = false;
  context.subscriptions.push(
    new vscode.Disposable(() => {
      extensionHostDeactivating = true;
    })
  );
  extensionBaseUri = context.extensionUri;
  persistentRegistry = new PersistentSessionStorage(await getPersistentSessionRegistryPath(context),
    identity => readSessionRegistryKey(identity, getBundledRustSidecarPath(context.extensionUri.fsPath)),
    message => { void vscode.window.showErrorMessage(message); },
    getBundledRustSidecarPath(context.extensionUri.fsPath), undefined, context.workspaceState);
  persistentSessionRecords.clear();
  persistentCleanupRequested = false;
  automaticPersistenceInProgress = false;
  persistenceGeneration = 0;
  savedPersistenceGeneration = -1;
  savedPersistenceRevisions = new WeakMap();
  startPersistentSessionRegistry(context);
  context.subscriptions.push(
    vscode.commands.registerCommand("r-console.createTerminal", () => {
      void createRTerminal(context);
    }),
    vscode.commands.registerCommand("r-console.createTerminalSide", () => {
      void createRTerminal(context, true);
    }),
    vscode.commands.registerCommand("r-console.managePersistentSessions", (review?: RecoveryReview) => {
      return managePersistentSessions(context, review);
    }),
    vscode.commands.registerCommand("r-console.insertPipeOperator", () =>
      getActiveRTerminal()?.insertPipeOperator()
    ),
    vscode.commands.registerCommand("r-console.triggerCompletion", () =>
      getActiveRTerminal()?.triggerCompletion()
    ),
    vscode.commands.registerCommand("r-console.searchHistory", () =>
      getActiveRTerminal()?.showHistoryPicker()
    ),
    vscode.commands.registerCommand("r-console.clearHistory", () =>
      getActiveRTerminal()?.clearCommandHistory()
    ),
    vscode.commands.registerCommand("r-console.restoreDefaultName", (target?: unknown) => {
      restoreDefaultConsoleName(target);
    }),
    vscode.window.onDidOpenTerminal(handleTerminalOpen),
    vscode.window.onDidChangeActiveTerminal(handleActiveTerminalChange),
    vscode.window.onDidCloseTerminal(handleTerminalClose),
    vscode.window.tabGroups.onDidChangeTabs(handleTerminalTabChange),
    vscode.window.onDidChangeActiveColorTheme(() => {
      refreshTerminalAppearance();
    }),
    vscode.workspace.onDidChangeConfiguration((event) => {
      if (event.affectsConfiguration("r.console")) {
        refreshTerminalAppearance();
      }
      const bracketedPasteScope = getBracketedPasteConfigScope();
      if (event.affectsConfiguration("r.bracketedPaste", bracketedPasteScope)) {
        warnIfBracketedPasteDisabled();
      }
    })
  );

  syncTerminalRecordsFromWindow();
  setRConsoleActiveContext(vscode.window.activeTerminal);
  void offerLegacySessionsAtStartup(persistentRegistry);
}

async function offerLegacySessionsAtStartup(registry: PersistentSessionStorage): Promise<void> {
  try {
    await discoverManagedPersistentSessions();
    if (extensionHostDeactivating || persistentRegistry !== registry) return;
    if (!registry.discovery.complete) {
      const detail = registry.discovery.failure ? ` ${registry.discovery.failure.message}` : "";
      void vscode.window.showErrorMessage(`Could not check all running R Console sessions.${detail} Open Manage Persistent Sessions and select Refresh to retry.`);
    }
    const entries = registry.legacySessions;
    if (!entries.length) return;
    await manageLegacySessions(registry, entries);
  } catch (error) {
    if (extensionHostDeactivating || persistentRegistry !== registry) return;
    const failure = sessionFailure(error, "read", error instanceof SyntaxError ? "invalid" : "file");
    void vscode.window.showErrorMessage(`Could not check older R Console sessions. ${failure.message} Open Manage Persistent Sessions to retry.`);
  }
}

function normalizeRExecutablePathForComparison(rPath: string): string {
  let normalized = path.resolve(rPath);
  try {
    normalized = fs.realpathSync.native(normalized);
  } catch {
  }
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

function disposeStalePersistentTerminalViews(): void {
  const persistentPids = new Set<number>();
  for (const entry of persistentSessionRecords.values()) {
    const pid = getPersistedRuntimePid(entry.terminal);
    if (typeof pid === "number") {
      persistentPids.add(pid);
    }
  }
  if (persistentPids.size === 0) {
    return;
  }

  for (const terminal of vscode.window.terminals) {
    if (resolveRecordFromTerminal(terminal)) {
      continue;
    }
    const pid = parseConsolePidFromTerminal(terminal);
    if (typeof pid !== "number" || !persistentPids.has(pid)) {
      continue;
    }
    ignoredTerminalCloseEvents.add(terminal);
    terminal.dispose();
  }
}

async function handleTerminalClose(closedTerminal: vscode.Terminal): Promise<void> {
  if (ignoredTerminalCloseEvents.has(closedTerminal)) {
    ignoredTerminalCloseEvents.delete(closedTerminal);
    terminalToRecord.delete(closedTerminal);
    setRConsoleActiveContext(vscode.window.activeTerminal, closedTerminal);
    return;
  }

  const record = resolveRecordFromTerminal(closedTerminal);
  if (!record) {
    setRConsoleActiveContext(vscode.window.activeTerminal, closedTerminal);
    // An incompatible session is never reattached. An identifiable remaining
    // extension-owned view may still request verified, authenticated shutdown.
    if (!extensionHostDeactivating && persistentRegistry && "pty" in closedTerminal.creationOptions) {
      await closeLegacyConsoleView(persistentRegistry, parseConsolePidFromTerminal(closedTerminal));
    }
    return;
  }

  record.terminalName = closedTerminal.name;
  record.rTerminal.setVscodeRSessionTerminal(undefined);
  record.rTerminal.preserveTerminalName(closedTerminal.name);
  detachTerminalFromRecord(record, closedTerminal);
  setRConsoleActiveContext(vscode.window.activeTerminal, closedTerminal);

  if (extensionHostDeactivating) {
    return;
  }

  await handleRunningConsoleClose(record);
}

async function createRTerminal(
  context: vscode.ExtensionContext,
  inSideEditor: boolean = false
): Promise<void> {
  if (!vscode.workspace.isTrusted) {
    void vscode.window.showErrorMessage(
      "R Console requires a trusted workspace because it launches local R executables."
    );
    return;
  }

  if (isVirtualWorkspace()) {
    void vscode.window.showErrorMessage(
      "R Console requires local file-system workspace access and is unavailable in virtual workspaces."
    );
    return;
  }

  warnIfBracketedPasteDisabled(true);

  const options = resolveRTerminalOptions();
  if (!options) {
    return;
  }

  const rTerminal = new RTerminal(options, context.extensionPath, undefined, undefined, {
    folder: context.globalStorageUri.fsPath,
    state: context.globalState,
  }, undefined, runtime => {
    if (!persistentRegistry) return Promise.reject(new Error("Session registration storage is unavailable"));
    return persistentRegistry.registerRuntime(runtime, options);
  });
  const record = createConsoleRecord(
    rTerminal,
    inSideEditor
      ? { kind: "editor", viewColumn: vscode.ViewColumn.Beside }
      : { kind: "panel" },
    true
  );

  attachTerminal(record);
  schedulePersistPersistentSessions();
}

function getActiveRTerminal(): RTerminal | undefined {
  const terminal = vscode.window.activeTerminal;
  return terminal ? resolveRecordFromTerminal(terminal)?.rTerminal : undefined;
}

function restoreDefaultConsoleName(target?: unknown): void {
  let record: ConsoleRecord | undefined;
  if (target && typeof target === "object") {
    record = terminalToRecord.get(target as vscode.Terminal);
  }

  const activeTab = vscode.window.tabGroups.activeTabGroup.activeTab;
  if (!record && activeTab?.input instanceof vscode.TabInputTerminal) {
    record = editorTabToRecord.get(activeTab);
  }
  if (!record && vscode.window.activeTerminal) {
    record = resolveRecordFromTerminal(vscode.window.activeTerminal);
  }
  if (!record) {
    return;
  }

  record.terminalName = record.rTerminal.restoreDefaultTerminalName();
  schedulePersistPersistentSessions();
}

function captureCustomConsoleName(record: ConsoleRecord): string | undefined {
  const terminalName =
    record.location.kind === "editor" && record.terminalName
      ? record.terminalName
      : record.terminal?.name ?? record.terminalName;
  if (terminalName) {
    record.rTerminal.preserveTerminalName(terminalName);
  }
  return terminalName && !isDefaultRuntimeTerminalName(terminalName)
    ? terminalName
    : undefined;
}

function setRConsoleActiveContext(
  terminal: vscode.Terminal | undefined,
  excludedTerminal?: vscode.Terminal
): void {
  const record = terminal && terminal !== excludedTerminal
    ? resolveRecordFromTerminal(terminal)
    : undefined;
  void vscode.commands.executeCommand(
    "setContext",
    R_CONSOLE_ACTIVE_CONTEXT,
    Boolean(record)
  );
}

async function managePersistentSessions(context: vscode.ExtensionContext, review?: RecoveryReview): Promise<void> {
  let sessions = review ? refreshManagedPersistentSessions() : await discoverManagedPersistentSessions();
  if (review && (review.action === "retry" || review.action === "close") && Array.isArray(review.sessionIds)) {
    const requested = new Set(review.sessionIds);
    const failed = sessions.filter(session => requested.has(session.sessionId) && currentAttachmentFailure(session));
    const selected = await pickPersistentSessions(failed,
      review.action === "retry" ? "Review failed sessions to retry" : "Review failed R runtimes to close permanently", true);
    // Revalidate after the review; a background success must never be closed by a stale notification.
    const refreshed = refreshManagedPersistentSessions();
    const chosen = new Set(selected.map(session => session.sessionId));
    const remaining = refreshed.filter(session => chosen.has(session.sessionId) && currentAttachmentFailure(session));
    if (remaining.length) {
      if (review.action === "retry") await attachPersistentSessions(remaining, context);
      else await closePersistentSessions(remaining, context, true);
    }
    return;
  }
  if (showPersistentSessionStatus(sessions)) return;
  while (true) {
    const compatible = sessions.filter(isCompatibleSession);
    const action = await pickManageAction(sessions);
    if (!action) {
      return;
    }

    if (action.action === "retryPersistence" && persistentRegistry) {
      persistentRegistry.retry();
      await retryNativeHost(persistentRegistry.nativeHelper, () => flushPersistPersistentSessions(true));
      sessions = includeLegacySessions(refreshManagedPersistentSessions());
      continue;
    }

    if (action.action === "refresh") {
      sessions = await discoverManagedPersistentSessions();
      if (showPersistentSessionStatus(sessions)) return;
      continue;
    }

    if (action.action === "attachAll") {
      await attachPersistentSessions(compatible.filter((session) => !session.attached), context);
      return;
    }

    if (action.action === "attach") {
      const selected = await pickPersistentSessions(
        compatible.filter((session) => !session.attached || currentAttachmentFailure(session)),
        "Select persistent R console sessions to attach"
      );
      if (selected.length > 0) {
        await attachPersistentSessions(selected, context);
      }
      return;
    }

    if (action.action === "detachAll") {
      detachPersistentSessions(compatible.filter((session) => session.attached));
      return;
    }

    if (action.action === "detach") {
      const selected = await pickPersistentSessions(
        compatible.filter((session) => session.attached),
        "Select persistent R console sessions to detach"
      );
      if (selected.length > 0) {
        detachPersistentSessions(selected);
      }
      return;
    }

    if (action.action === "closeAll") {
      await closePersistentSessions(sessions, context);
      return;
    }

    const selected = await pickPersistentSessions(
      sessions,
      "Select persistent R console sessions to close permanently"
    );
    if (selected.length > 0) {
      await closePersistentSessions(selected, context);
    }
    return;
  }
}

async function discoverManagedPersistentSessions(): Promise<ManagedSession[]> {
  const registry = persistentRegistry;
  if (registry) {
    await retryNativeHost(registry.nativeHelper, async () => {
      const entries = await registry.discover();
      if (extensionHostDeactivating || persistentRegistry !== registry) return;
      for (const entry of entries) {
        const id = entry.terminal.runtime.sessionId;
        // Locally captured output and names take precedence over discovery metadata.
        if (!persistentSessionRecords.has(id) || persistentSessionRecords.get(id)?.runtimeOnly) {
          persistentSessionRecords.set(id, entry);
        }
      }
    });
  }
  disposeStalePersistentTerminalViews();
  return includeLegacySessions(refreshManagedPersistentSessions());
}

function includeLegacySessions(current: ManagedPersistentSession[]): ManagedSession[] {
  const identities = new Set(current.map(session => session.sessionId));
  const legacy = (persistentRegistry?.legacySessions ?? []).filter(entry => !identities.has(entry.terminal.runtime.sessionId));
  return [...current, ...legacy.map((entry): ManagedLegacySession => ({
    incompatible: true, sessionId: entry.terminal.runtime.sessionId, entry,
    pid: getPersistedRuntimePid(entry.terminal), attached: false,
  }))];
}

function showPersistentSessionStatus(sessions: readonly ManagedSession[]): boolean {
  if (sessions.length > 0 || persistentRegistry?.legacySessions.length) return false;
  if (persistentRegistry?.discovery.complete === false || persistentRegistry?.failure || persistentRegistry?.hasPendingCleanup) return false;
  void vscode.window.showInformationMessage("No persistent R Console sessions were found for this workspace.");
  return true;
}

function refreshManagedPersistentSessions(): ManagedPersistentSession[] {
  prunePersistentSessionRegistry();
  return collectManagedPersistentSessions();
}

function collectManagedPersistentSessions(): ManagedPersistentSession[] {
  const sessions = new Map<string, ManagedPersistentSession>();

  for (const entry of persistentSessionRecords.values()) {
    const sessionId = entry.terminal.runtime.sessionId;
    sessions.set(sessionId, {
      sessionId,
      entry,
      pid: getPersistedRuntimePid(entry.terminal),
      attached: false,
    });
  }

  for (const record of new Set(rTerminalToRecord.values())) {
    if (!record.rTerminal.isRunning()) {
      continue;
    }
    const exported = record.rTerminal.exportPersistentState();
    const retained = record.sessionId ? persistentSessionRecords.get(record.sessionId) : undefined;
    const terminal = exported ?? retained?.terminal;
    if (!terminal) continue;
    const sessionId = terminal.runtime.sessionId;
    const terminalName = captureCustomConsoleName(record);
    record.terminalName = terminalName;
    const entry: PersistedConsoleRecord = {
      terminal,
      location: record.location,
      terminalName,
      ...(!exported && retained?.runtimeOnly ? { runtimeOnly: true as const } : {}),
    };
    persistentSessionRecords.set(sessionId, entry);
    sessions.set(sessionId, {
      sessionId,
      entry,
      attachedRecord: record,
      pid: getPersistedRuntimePid(terminal),
      attached: true,
    });
  }

  return [...sessions.values()]
    .filter((session) => hasLivePersistedRuntime(session.entry))
    .sort((left, right) => formatManagedSessionLabel(left).localeCompare(formatManagedSessionLabel(right)));
}

function prunePersistentSessionRegistry(): void {
  for (const [sessionId, entry] of persistentSessionRecords) {
    if (!hasLivePersistedRuntime(entry)) {
      persistentSessionRecords.delete(sessionId);
      persistentCleanupRequested = true;
    }
  }
}

async function pickManageAction(
  sessions: readonly ManagedSession[]
): Promise<ManageAction | undefined> {
  const compatible = sessions.filter(isCompatibleSession);
  const incompatibleCount = sessions.length - compatible.length;
  const runningDescription = `${sessions.length} running${incompatibleCount ? ` · ${incompatibleCount} incompatible` : ""}`;
  const detachedCount = compatible.filter((session) => !session.attached).length;
  const attachedCount = compatible.length - detachedCount;
  const retryCount = sessions.filter(session => session.attached && currentAttachmentFailure(session)).length;
  const actions: ManageAction[] = [];

  if (detachedCount > 0) {
    actions.push(
      {
        label: "Attach Session...",
        description: `${detachedCount} detached`,
        action: "attach",
      },
      {
        label: "Attach All Detached Sessions",
        description: `${detachedCount} detached`,
        action: "attachAll",
      }
    );
  }

  if (detachedCount === 0 && retryCount > 0) {
    actions.push({ label: "Attach Session...", description: `${retryCount} awaiting vscode-R attachment`, action: "attach" });
  }

  if (attachedCount > 0) {
    actions.push(
      {
        label: "Detach Session...",
        description: `${attachedCount} attached`,
        action: "detach",
      },
      {
        label: "Detach All Attached Sessions",
        description: `${attachedCount} attached`,
        action: "detachAll",
      }
    );
  }

  actions.push(
    {
      label: "Close Session...",
      description: runningDescription,
      action: "close",
    },
    {
      label: "Close All Sessions",
      description: runningDescription,
      action: "closeAll",
    },
    {
      label: "Refresh",
      action: "refresh",
    }
  );

  if (persistentRegistry?.failure || persistentRegistry?.hasPendingCleanup) {
    actions.push({ label: "Retry Saving and Cleanup", action: "retryPersistence",
      detail: persistentRegistry.failure?.message ?? "Saved-file cleanup is pending." });
  }

  return vscode.window.showQuickPick(actions, {
    placeHolder: persistentRegistry?.discovery.complete === false
      ? "Session discovery incomplete. Refresh to retry."
      : "Manage persistent R console sessions",
  });
}

async function pickPersistentSessions<T extends ManagedSession>(
  sessions: readonly T[],
  placeHolder: string,
  preselect = false
): Promise<T[]> {
  if (sessions.length === 0) {
    void vscode.window.showInformationMessage("No matching persistent R console sessions are running.");
    return [];
  }

  const picks = sessions.map((session): ManagedSessionPick<T> => ({
    label: formatManagedSessionLabel(session),
    description: session.incompatible ? "Incompatible — cannot attach; shutdown recommended."
      : currentAttachmentFailure(session)?.stage === "runtime" ? "runtime connection failed"
      : currentAttachmentFailure(session)?.stage === "vscode-r" ? "console usable; vscode-R attachment failed"
      : session.attached ? "attached" : "detached",
    picked: preselect,
    detail: formatManagedSessionDetail(session),
    session,
  }));

  const selected = await vscode.window.showQuickPick(picks, {
    canPickMany: true,
    placeHolder,
  });
  return selected?.map((pick) => pick.session) ?? [];
}

function currentAttachmentFailure(session: ManagedSession): Extract<AttachmentResult, { status: "failed" }> | undefined {
  if (session.incompatible || attachmentOperations.has(session.sessionId)) return;
  const state = session.attachedRecord?.rTerminal.attachment;
  if (state) return state.failure;
  return attachmentFailures.get(session.sessionId);
}

async function reportAttachmentFailures(sessions: readonly ManagedPersistentSession[]): Promise<void> {
  if (extensionHostDeactivating) return;
  const failed = sessions.filter(session => currentAttachmentFailure(session));
  if (!failed.length) return;
  const groups = (["runtime", "vscode-r"] as const).flatMap(stage => {
    const matching = failed.filter(session => currentAttachmentFailure(session)?.stage === stage);
    if (!matching.length) return [];
    const labels = matching.map(session => `R Console (${session.pid ?? session.sessionId.slice(0, 8)})`).join(", ");
    return [stage === "runtime"
      ? `${labels}: runtime connection failed. vscode-R attachment was not attempted.`
      : `${labels}: vscode-R attachment failed. The R console${matching.length === 1 ? " remains" : "s remain"} usable.`];
  });
  const message = `${groups.join(" ")} Retry through Manage Persistent Sessions later.`;
  const action = await vscode.window.showErrorMessage(message, "Retry", "Close");
  if (action === "Retry" || action === "Close") {
    await vscode.commands.executeCommand("r-console.managePersistentSessions", {
      action: action === "Retry" ? "retry" : "close", sessionIds: failed.map(session => session.sessionId),
    } satisfies RecoveryReview);
  }
}

async function attachPersistentSessions(sessions: readonly ManagedPersistentSession[], context: vscode.ExtensionContext): Promise<void> {
  if (sessions.length) persistentRegistry?.retry();
  const liveViews = new Map(collectManagedPersistentSessions().map(session => [session.sessionId, session]));
  const unique = [...new Map(sessions.map(session => [session.sessionId, liveViews.get(session.sessionId) ?? session])).values()];
  let completed: ManagedPersistentSession[] = [];
  const reports: Promise<void>[] = [];
  const reportCompleted = (session: ManagedPersistentSession): void => {
    completed.push(session);
    if (completed.length !== 1) return;
    // Coalesce results from the same turn without waiting for busy R sessions.
    queueMicrotask(() => {
      const batch = completed;
      completed = [];
      const current = collectManagedPersistentSessions();
      const report = reportAttachmentFailures(batch.map(item => current.find(view => view.sessionId === item.sessionId) ?? item));
      // A notification action can reject before other selected sessions settle.
      void report.catch(() => {});
      reports.push(report);
    });
  };
  await Promise.all(unique.map(async session => {
    let operation = attachmentOperations.get(session.sessionId);
    if (operation) { await operation; return; }
    attachmentFailures.delete(session.sessionId);
    const attach = () => attachPersistentSession(session, context);
    operation = (persistentRegistry ? retryNativeHost(persistentRegistry.nativeHelper, attach) : attach()).catch((error): AttachmentResult => ({
      status: "failed", stage: "runtime", message: error instanceof Error ? error.message : String(error),
    }));
    attachmentOperations.set(session.sessionId, operation);
    try {
      const result = await operation;
      if (result.status === "failed") attachmentFailures.set(session.sessionId, result);
    } finally {
      if (attachmentOperations.get(session.sessionId) === operation) attachmentOperations.delete(session.sessionId);
      for (const record of rTerminalToRecord.values()) {
        if (record.sessionId === session.sessionId) record.rTerminal.attachment.managed = false;
      }
    }
    schedulePersistPersistentSessions();
    reportCompleted(session);
  }));
  await Promise.all(reports);
}

async function attachPersistentSession(session: ManagedPersistentSession, context: vscode.ExtensionContext): Promise<AttachmentResult> {
  if (session.attachedRecord) {
    revealConsoleRecord(session.attachedRecord);
    const terminal = session.attachedRecord.rTerminal;
    if (terminal.attachment.state === "pending") return terminal.attachment.result;
    if (terminal.attachment.failure?.stage === "vscode-r") return terminal.retrySessionAttachment();
    return { status: "ready" };
  }
  if (!hasLivePersistedRuntime(session.entry)) {
    persistentSessionRecords.delete(session.sessionId);
    persistentCleanupRequested = true;
    return { status: "cancelled" };
  }
  const currentOptions = resolveRTerminalOptions();
  if (!currentOptions) {
    return { status: "cancelled" };
  }
  const persistedOptions = session.entry.terminal.options;
  const rPathChanged =
    normalizeRExecutablePathForComparison(currentOptions.rPath) !==
    normalizeRExecutablePathForComparison(persistedOptions.rPath);
  if (rPathChanged) {
    const result = await vscode.window.showWarningMessage(
      `A new R version was detected. Close the persistent R session before relaunching it, or change the R path setting back to "${persistedOptions.rPath}".`,
      { modal: true },
      "Close R Sessions",
      "Change R Path"
    );
    if (result === "Close R Sessions") {
      await closeDetachedPersistentSessions([session], context);
      return { status: "cancelled" };
    }
    if (result === "Change R Path") {
      await vscode.commands.executeCommand(
        "workbench.action.openSettings",
        `r.${getPlatformRPathConfigEntry()}`
      );
    }
    return { status: "cancelled" };
  }

  const options = {
    ...currentOptions,
    ...persistedOptions,
    rArgs: [...persistedOptions.rArgs],
  };

  if (persistentRegistry && session.entry.runtimeOnly) {
    session.entry = await persistentRegistry.restoreReplay(session.entry);
  }

  const terminalName =
    session.entry.terminalName &&
    !isDefaultRuntimeTerminalName(session.entry.terminalName)
      ? session.entry.terminalName
      : undefined;
  const attachment = new SessionAttachment(true);
  const rTerminal = new RTerminal(
    options,
    context.extensionPath,
    session.entry.terminal,
    terminalName,
    { folder: context.globalStorageUri.fsPath, state: context.globalState },
    attachment,
    runtime => {
      if (!persistentRegistry) return Promise.reject(new Error("Session registration storage is unavailable"));
      return persistentRegistry.registerRuntime(runtime, options);
    }
  );
  const record = createConsoleRecord(rTerminal, session.entry.location);
  record.terminalName = terminalName;
  record.sessionId = session.sessionId;
  attachTerminal(record, true);
  return attachment.result;
}

function detachPersistentSessions(sessions: readonly ManagedPersistentSession[]): void {
  for (const session of sessions) {
    if (session.attachedRecord) {
      detachConsoleRecord(session.attachedRecord);
    }
  }
  void persistPersistentSessions();
}

function detachConsoleRecord(record: ConsoleRecord): void {
  const location = record.location;
  const terminalToDispose = record.terminal;
  const terminalName = captureCustomConsoleName(record);
  const persistedTerminal = record.rTerminal.detachPersistentSession();
  if (!persistedTerminal) {
    return;
  }
  trackTerminalCleanup(record.rTerminal.dispose());

  persistentSessionRecords.set(persistedTerminal.runtime.sessionId, {
    terminal: persistedTerminal,
    location,
    terminalName,
  });

  if (terminalToDispose) {
    ignoredTerminalCloseEvents.add(terminalToDispose);
  }

  disposeConsoleRecord(record);
  if (terminalToDispose) {
    terminalToDispose.dispose();
  }
}

function revealConsoleRecord(record: ConsoleRecord): void {
  if (record.terminal) {
    record.terminal.show(false);
    return;
  }
  reattachRunningTerminal(record);
}

async function closePersistentSessions(
  sessions: readonly ManagedSession[],
  context: vscode.ExtensionContext,
  failedOnly = false
): Promise<void> {
  let liveSessions = sessions.filter(session => session.incompatible
    ? session.pid !== undefined && isProcessAlive(session.pid) : hasLivePersistedRuntime(session.entry));
  if (liveSessions.length === 0) {
    void vscode.window.showInformationMessage("No selected persistent R console sessions are still running.");
    return;
  }

  const incompatibleCount = liveSessions.filter(session => session.incompatible).length;
  const result = await vscode.window.showWarningMessage(
    `Close ${liveSessions.length} persistent R console session${liveSessions.length === 1 ? "" : "s"} permanently?${incompatibleCount ? ` Includes ${incompatibleCount} incompatible.` : ""}`,
    { modal: true },
    "Close"
  );
  if (result !== "Close") {
    return;
  }

  if (failedOnly) {
    const selected = new Set(liveSessions.map(session => session.sessionId));
    liveSessions = refreshManagedPersistentSessions().filter(session =>
      selected.has(session.sessionId) && currentAttachmentFailure(session));
  }
  for (const session of liveSessions) {
    if (session.incompatible && persistentRegistry) await closeSelectedLegacySession(persistentRegistry, session.entry);
  }
  const compatible = liveSessions.filter(isCompatibleSession);
  const detachedSessions = compatible.filter((session) => !session.attachedRecord);
  await closeDetachedPersistentSessions(detachedSessions, context);

  for (const session of compatible) {
    if (session.attachedRecord) {
      if (await closeConsoleRecordPermanently(session.attachedRecord)) {
        attachmentFailures.delete(session.sessionId);
      }
    }
  }
}

async function closeDetachedPersistentSessions(
  sessions: readonly ManagedPersistentSession[],
  context: vscode.ExtensionContext
): Promise<void> {
  if (sessions.length === 0) {
    return;
  }

  const backend = createRuntimeBackend(context.extensionPath);
  if (!backend) {
    void vscode.window.showErrorMessage("R Console sidecar backend not found; detached sessions could not be closed.");
    return;
  }

  for (const session of sessions) {
    try {
      const handle = backend.reconnect(session.entry.terminal.runtime);
      await backend.closeAndWait(handle);
      disposeVscodeRIntegrationForRuntimeSession(session.sessionId);
      persistentSessionRecords.delete(session.sessionId);
      attachmentFailures.delete(session.sessionId);
      await cleanupPersistentSessions();
    } catch (error) {
      void vscode.window.showErrorMessage(`Could not close ${formatManagedSessionLabel(session)}: ${String(error)}. Its session record has been kept.`);
    }
  }
}

function formatManagedSessionLabel(session: ManagedSession): string {
  if (
    session.entry.terminalName &&
    !isDefaultRuntimeTerminalName(session.entry.terminalName)
  ) {
    return session.entry.terminalName;
  }
  return typeof session.pid === "number"
    ? `R Console (${session.pid})`
    : `R Console (${session.sessionId.slice(0, 8)})`;
}

function formatManagedSessionDetail(session: ManagedSession): string {
  const cwd = session.entry.terminal.options?.cwd || "default working directory";
  return `cwd: ${cwd} | session: ${session.sessionId}`;
}

function warnIfBracketedPasteDisabled(force: boolean = false): void {
  if (!force && rTerminalToRecord.size === 0) {
    return;
  }

  const enabled = vscode.workspace
    .getConfiguration("r", getBracketedPasteConfigScope())
    .get<boolean>("bracketedPaste", false);
  if (enabled) {
    return;
  }

  void vscode.window.showWarningMessage(
    "Set r.bracketedPaste to true for correct editor-send behavior in R Console.",
    "Open Settings"
  ).then((selection) => {
    if (selection === "Open Settings") {
      void vscode.commands.executeCommand("workbench.action.openSettings", "r.bracketedPaste");
    }
  });
}

function getBracketedPasteConfigScope(): vscode.ConfigurationScope | undefined {
  const activeDocumentUri = vscode.window.activeTextEditor?.document.uri;
  if (activeDocumentUri && activeDocumentUri.scheme === "file") {
    return activeDocumentUri;
  }

  return vscode.workspace.workspaceFolders?.find((folder) => folder.uri.scheme === "file")?.uri;
}

function createConsoleRecord(
  rTerminal: RTerminal,
  location: TerminalContext,
  newSession = false
): ConsoleRecord {
  const record: ConsoleRecord = {
    rTerminal,
    location,
    pidSubscription: new vscode.Disposable(() => {}),
  };

  record.pidSubscription = rTerminal.onDidChangePid((pid) => {
    updateConsoleRecordPid(record, pid);
    schedulePersistPersistentSessions();
  });

  const cleanupEndedSessions = (): void => {
    if (!newSession || !rTerminal.attachment.runtimeReady) return;
    newSession = false;
    void persistentRegistry?.cleanup();
  };
  rTerminal.attachment.onReady = () => {
    cleanupEndedSessions();
    const id = getPersistentSessionIdForRecord(record);
    if (id) attachmentFailures.delete(id);
  };
  rTerminal.attachment.onFailure = failure => {
    cleanupEndedSessions();
    const id = getPersistentSessionIdForRecord(record);
    if (!id) {
      void vscode.window.showErrorMessage(failure.message);
      return;
    }
    attachmentFailures.set(id, failure);
    const session = collectManagedPersistentSessions().find(session => session.sessionId === id);
    if (session) void reportAttachmentFailures([session]);
  };
  rTerminalToRecord.set(rTerminal, record);
  updateConsoleRecordPid(record, rTerminal.getPid());
  schedulePersistPersistentSessions();
  return record;
}

function updateConsoleRecordPid(
  record: ConsoleRecord,
  pid: number | undefined
): void {
  if (record.pid === pid) {
    return;
  }

  if (typeof record.pid === "number") {
    pidToRecord.delete(record.pid);
  }

  record.pid = pid;

  if (typeof pid === "number" && Number.isFinite(pid) && pid > 0) {
    pidToRecord.set(pid, record);
    syncConsoleRecordLocationFromTabs(record);
  }
  schedulePersistPersistentSessions();
}

function detachTerminalFromRecord(
  record: ConsoleRecord,
  terminal: vscode.Terminal
): void {
  terminalToRecord.delete(terminal);
  if (record.terminal === terminal) {
    record.terminal = undefined;
  }
  schedulePersistPersistentSessions();
}

function disposeConsoleRecord(record: ConsoleRecord): void {
  if (typeof record.pid === "number") {
    pidToRecord.delete(record.pid);
  }
  record.pid = undefined;
  record.pidSubscription.dispose();
  record.rTerminal.attachment.onFailure = undefined;
  record.rTerminal.attachment.onReady = undefined;
  record.rTerminal.setVscodeRSessionTerminal(undefined);
  rTerminalToRecord.delete(record.rTerminal);

  for (const [terminal, mappedRecord] of terminalToRecord) {
    if (mappedRecord === record) {
      terminalToRecord.delete(terminal);
    }
  }
  for (const [tab, mappedRecord] of editorTabToRecord) {
    if (mappedRecord === record) {
      editorTabToRecord.delete(tab);
    }
  }
  record.terminal = undefined;
  schedulePersistPersistentSessions();
}

async function closeConsoleRecordPermanently(record: ConsoleRecord): Promise<boolean> {
  const terminalToDispose = record.terminal;
  record.sessionId ??= getPersistentSessionIdForRecord(record);
  try {
    const closing = record.rTerminal.forceClose();
    trackTerminalCleanup(closing);
    await closing;
  } catch (error) {
    void vscode.window.showErrorMessage(`Could not close R Console: ${String(error)}. Its session record has been kept.`);
    return false;
  }
  forgetPersistentSessionForRecord(record);
  disposeConsoleRecord(record);
  if (terminalToDispose) {
    terminalToDispose.dispose();
  }
  await cleanupPersistentSessions();
  return true;
}

function forgetPersistentSessionForRecord(record: ConsoleRecord): void {
  const sessionId = getPersistentSessionIdForRecord(record);
  if (sessionId) {
    persistentSessionRecords.delete(sessionId);
    persistentCleanupRequested = true;
    attachmentFailures.delete(sessionId);
  }
}

function getPersistentSessionIdForRecord(record: ConsoleRecord): string | undefined {
  if (record.sessionId) return record.sessionId;
  const state = record.rTerminal.exportPersistentState();
  if (state?.runtime.sessionId) {
    return state.runtime.sessionId;
  }

  if (typeof record.pid !== "number") {
    return undefined;
  }
  for (const [sessionId, entry] of persistentSessionRecords) {
    if (getPersistedRuntimePid(entry.terminal) === record.pid) {
      return sessionId;
    }
  }
  return undefined;
}

function reattachRunningTerminal(record: ConsoleRecord): void {
  record.rTerminal.reattachToNewTerminal(record.terminalName);
  attachTerminal(record, true);
}

async function handleRunningConsoleClose(record: ConsoleRecord): Promise<void> {
  if (closeConfirmationInProgress.has(record)) {
    return;
  }

  if (!record.rTerminal.requiresCloseConfirmation()) {
    const id = getPersistentSessionIdForRecord(record);
    const saved = id && persistentSessionRecords.get(id);
    if (!saved || !hasLivePersistedRuntime(saved)) forgetPersistentSessionForRecord(record);
    trackTerminalCleanup(record.rTerminal.dispose());
    disposeConsoleRecord(record);
    return;
  }

  closeConfirmationInProgress.add(record);
  try {
    reattachRunningTerminal(record);

    const result = await vscode.window.showWarningMessage(
      "Are you sure you want to close the R console?",
      { modal: true },
      "Close"
    );

    if (result === "Close" || !record.rTerminal.requiresCloseConfirmation()) {
      await closeConsoleRecordPermanently(record);
      return;
    }
  } finally {
    closeConfirmationInProgress.delete(record);
  }
}

function attachTerminal(
  record: ConsoleRecord,
  preserveFocusOverride?: boolean
): vscode.Terminal {
  const terminalOptions: vscode.ExtensionTerminalOptions = {
    name: record.terminalName ?? record.rTerminal.getTerminalName(),
    pty: record.rTerminal,
    iconPath: extensionBaseUri
      ? vscode.Uri.joinPath(extensionBaseUri, "images", "Rlogo.png")
      : new vscode.ThemeIcon("terminal"),
    isTransient: true,
  };

  if (record.location.kind === "editor") {
    terminalOptions.location = { viewColumn: record.location.viewColumn };
  }

  const terminal = vscode.window.createTerminal(terminalOptions);
  if (record.terminal) {
    terminalToRecord.delete(record.terminal);
  }
  record.terminal = terminal;
  terminalToRecord.set(terminal, record);
  record.rTerminal.setVscodeRSessionTerminal(terminal);

  const alwaysUseActive = vscode.workspace.getConfiguration("r").get<boolean>("alwaysUseActiveTerminal");
  const preserveFocus =
    preserveFocusOverride ?? alwaysUseActive === false;
  terminal.show(preserveFocus);
  setRConsoleActiveContext(vscode.window.activeTerminal);
  return terminal;
}

function handleTerminalOpen(terminal: vscode.Terminal): void {
  syncTerminalRecord(terminal);
  const record = resolveRecordFromTerminal(terminal);
  if (record?.terminal === terminal) {
    // Register once VS Code has actually opened the terminal. Upstream rejects
    // registrations for terminals not yet present in window.terminals.
    record.rTerminal.setVscodeRSessionTerminal(terminal);
  }
  setRConsoleActiveContext(vscode.window.activeTerminal);
}

async function handleActiveTerminalChange(
  terminal: vscode.Terminal | undefined
): Promise<void> {
  if (terminal) {
    syncTerminalRecord(terminal);
  }
  setRConsoleActiveContext(terminal);

  // An extension-owned pseudoterminal need not have a native shell PID.
  if (vscode.window.activeTerminal !== terminal) {
    return;
  }

  const activeRecord = terminal ? resolveRecordFromTerminal(terminal) : undefined;
  for (const record of rTerminalToRecord.values()) {
    const active = record === activeRecord;
    record.rTerminal.setVscodeRSessionActive(active, active ? terminal : undefined);
  }
}

function resolveRecordFromTerminal(
  terminal: vscode.Terminal
): ConsoleRecord | undefined {
  const directRecord = terminalToRecord.get(terminal);
  if (directRecord) {
    return directRecord;
  }

  const rTerminal = resolveRTerminalFromCreationOptions(terminal);
  if (rTerminal) {
    const record = rTerminalToRecord.get(rTerminal);
    if (record) {
      terminalToRecord.set(terminal, record);
      return record;
    }
  }

  return undefined;
}

function syncTerminalRecordsFromWindow(): void {
  for (const terminal of vscode.window.terminals) {
    syncTerminalRecord(terminal);
  }
}

function syncTerminalRecord(terminal: vscode.Terminal): void {
  if (terminalToRecord.has(terminal)) {
    return;
  }

  const record = resolveRecordFromTerminal(terminal);
  if (record) {
    terminalToRecord.set(terminal, record);
  }
}

function resolveRTerminalFromCreationOptions(
  terminal: vscode.Terminal
): RTerminal | undefined {
  const options = terminal.creationOptions;
  if (!("pty" in options) || !(options.pty instanceof RTerminal)) {
    return undefined;
  }
  return options.pty;
}

function parseConsolePidFromTerminal(
  terminal: vscode.Terminal
): number | undefined {
  for (const name of getTerminalCandidateNames(terminal)) {
    const pid = parseConsolePidFromLabel(name);
    if (typeof pid === "number") {
      return pid;
    }
  }
  return undefined;
}

function getTerminalCandidateNames(terminal: vscode.Terminal): string[] {
  const names = new Set<string>();
  if (terminal.name.length > 0) {
    names.add(terminal.name);
  }
  const options = terminal.creationOptions;
  if ("name" in options && typeof options.name === "string" && options.name.length > 0) {
    names.add(options.name);
  }
  return [...names];
}

function parseConsolePidFromLabel(label: string): number | undefined {
  const match = label.match(R_CONSOLE_PID_LABEL_PATTERN);
  if (!match) {
    return undefined;
  }

  const pid = Number.parseInt(match[1], 10);
  return Number.isFinite(pid) && pid > 0 ? pid : undefined;
}

function handleTerminalTabChange(event: vscode.TabChangeEvent): void {
  syncTerminalRecordsFromWindow();

  const openTabs = new Set<vscode.Tab>();
  for (const group of vscode.window.tabGroups.all) {
    for (const tab of group.tabs) {
      openTabs.add(tab);
      if (!(tab.input instanceof vscode.TabInputTerminal)) {
        continue;
      }

      const pid = parseConsolePidFromLabel(tab.label);
      let record = editorTabToRecord.get(tab);
      if (!record && typeof pid === "number") {
        record = pidToRecord.get(pid);
      }
      if (!record) {
        const records = new Set<ConsoleRecord>();
        for (const [terminal, mappedRecord] of terminalToRecord) {
          if (terminal.name === tab.label) {
            records.add(mappedRecord);
          }
        }
        if (records.size === 1) {
          record = [...records][0];
        }
      }
      if (!record) {
        continue;
      }

      editorTabToRecord.set(tab, record);
      record.terminalName = tab.label;
      record.rTerminal.preserveTerminalName(tab.label);
      record.location = {
        kind: "editor",
        viewColumn: tab.group.viewColumn,
      };
      schedulePersistPersistentSessions();
    }
  }

  for (const tab of event.closed) {
    if (!(tab.input instanceof vscode.TabInputTerminal)) {
      continue;
    }

    const record = editorTabToRecord.get(tab);
    editorTabToRecord.delete(tab);
    if (!record) {
      // The editor tab can close independently of its terminal. Do not
      // infer an old R session from a tab title alone.
      const pid = parseConsolePidFromLabel(tab.label);
      if (!extensionHostDeactivating && persistentRegistry && pid !== undefined &&
          ![...openTabs].some(open => open.input instanceof vscode.TabInputTerminal &&
            parseConsolePidFromLabel(open.label) === pid) &&
          vscode.window.terminals.some(terminal => "pty" in terminal.creationOptions &&
            parseConsolePidFromTerminal(terminal) === pid && !resolveRecordFromTerminal(terminal))) {
        void closeLegacyConsoleView(persistentRegistry, pid);
      }
      continue;
    }
    if (extensionHostDeactivating || closeConfirmationInProgress.has(record)) continue;

    let stillOpenInEditor = false;
    for (const [openTab, mappedRecord] of editorTabToRecord) {
      if (mappedRecord === record && openTabs.has(openTab)) {
        stillOpenInEditor = true;
        break;
      }
    }
    if (stillOpenInEditor) {
      continue;
    }

    record.terminalName = tab.label;
    record.rTerminal.preserveTerminalName(tab.label);
    record.location = {
      kind: "editor",
      viewColumn: tab.group.viewColumn,
    };

    const terminal = record.terminal;
    if (terminal) {
      ignoredTerminalCloseEvents.add(terminal);
      detachTerminalFromRecord(record, terminal);
      terminal.dispose();
    }
    void handleRunningConsoleClose(record);
  }
}

function syncConsoleRecordLocationFromTabs(record: ConsoleRecord): void {
  if (typeof record.pid !== "number") {
    return;
  }

  const tab = findEditorTabByPid(record.pid);
  if (!tab) {
    return;
  }

  editorTabToRecord.set(tab, record);
  record.terminalName = tab.label;
  record.rTerminal.preserveTerminalName(tab.label);
  record.location = {
    kind: "editor",
    viewColumn: tab.group.viewColumn,
  };
  schedulePersistPersistentSessions();
}

function findEditorTabByPid(pid: number): vscode.Tab | undefined {
  for (const group of vscode.window.tabGroups.all) {
    for (const tab of group.tabs) {
      if (!(tab.input instanceof vscode.TabInputTerminal)) {
        continue;
      }
      if (parseConsolePidFromLabel(tab.label) !== pid) {
        continue;
      }
      return tab;
    }
  }

  return undefined;
}

export async function deactivate(): Promise<void> {
  extensionHostDeactivating = true;
  if (persistHeartbeatTimer) {
    clearInterval(persistHeartbeatTimer);
    persistHeartbeatTimer = undefined;
  }
  await flushPersistPersistentSessions();
  for (const record of new Set(rTerminalToRecord.values())) {
    record.pidSubscription.dispose();
    record.rTerminal.attachment.onFailure = undefined;
    record.rTerminal.attachment.onReady = undefined;
    trackTerminalCleanup(record.rTerminal.dispose());
  }
  terminalToRecord.clear();
  rTerminalToRecord.clear();
  pidToRecord.clear();
  editorTabToRecord.clear();
  await Promise.allSettled([...pendingTerminalCleanups]);
  await disposeHistoryWorker();
  persistentRegistry?.dispose();
  persistentRegistry = undefined;
  disposeConsoleLspOutputChannel();
}

function startPersistentSessionRegistry(context: vscode.ExtensionContext): void {
  persistHeartbeatTimer = setInterval(() => {
    if (!extensionHostDeactivating && (persistentCleanupRequested || rTerminalToRecord.size > 0 || persistentSessionRecords.size > 0 || persistentRegistry?.hasLegacyPersistence || persistentRegistry?.cleanupRetryable)) {
      void persistPersistentSessions(false, true);
    }
  }, PERSIST_HEARTBEAT_MS);
  context.subscriptions.push(
    new vscode.Disposable(() => {
      if (persistHeartbeatTimer) {
        clearInterval(persistHeartbeatTimer);
        persistHeartbeatTimer = undefined;
      }
      if (persistDebounceTimer) {
        clearTimeout(persistDebounceTimer);
        persistDebounceTimer = undefined;
      }
    })
  );
}

function schedulePersistPersistentSessions(): void {
  persistenceGeneration++;
  if (extensionHostDeactivating || !persistentRegistry) {
    return;
  }
  if (persistDebounceTimer) clearTimeout(persistDebounceTimer);
  persistDebounceTimer = setTimeout(() => {
    persistDebounceTimer = undefined;
    void persistPersistentSessions(false, true);
  }, PERSIST_DEBOUNCE_MS);
}

async function cleanupPersistentSessions(): Promise<void> {
  if (persistDebounceTimer) {
    clearTimeout(persistDebounceTimer);
    persistDebounceTimer = undefined;
  }
  persistentCleanupRequested = false;
  await persistentRegistry?.cleanup();
}

async function flushPersistPersistentSessions(cleanup = false): Promise<void> {
  if (persistDebounceTimer) {
    clearTimeout(persistDebounceTimer);
    persistDebounceTimer = undefined;
  }
  await persistPersistentSessions(cleanup);
}

async function persistPersistentSessions(cleanup = false, automatic = false): Promise<void> {
  if (!persistentRegistry || (automatic && automaticPersistenceInProgress)) {
    return;
  }
  if (automatic) automaticPersistenceInProgress = true;
  try {
    const live = [...new Set(rTerminalToRecord.values())].filter(record => record.rTerminal.isRunning());
    let deferred = false;
    const canContinue = automatic ? () => {
      const idle = !extensionHostDeactivating &&
        [...rTerminalToRecord.values()].every(record => !record.rTerminal.isRunning() || record.rTerminal.canAutosave());
      deferred ||= !idle;
      return idle;
    } : undefined;
    if (canContinue && !canContinue()) return;
    for (const record of live) {
      const terminalName = captureCustomConsoleName(record);
      if (terminalName !== record.terminalName) {
        record.terminalName = terminalName;
        persistenceGeneration++;
      }
    }
    const generation = persistenceGeneration;
    const revisions = live.map(record => [record.rTerminal, record.rTerminal.getPersistenceRevision()] as const);
    const changed = generation !== savedPersistenceGeneration ||
      revisions.some(([terminal, revision]) => savedPersistenceRevisions.get(terminal) !== revision);
    cleanup ||= [...persistentSessionRecords.values()].some(entry => !hasLivePersistedRuntime(entry));
    if (automatic && (!changed || !persistentRegistry.canSaveReplay)) {
      if (cleanup || persistentCleanupRequested || persistentRegistry.hasLegacyPersistence || persistentRegistry.cleanupRetryable) {
        persistentCleanupRequested = false;
        for (const [id, entry] of persistentSessionRecords) {
          if (!hasLivePersistedRuntime(entry)) persistentSessionRecords.delete(id);
        }
        if (!await persistentRegistry.cleanup(canContinue) && deferred) persistentCleanupRequested = true;
      }
      return;
    }

    const sessionMap = new Map(persistentSessionRecords);
    for (const record of live) {
      const terminal = record.rTerminal.exportPersistentState();
      if (!terminal) {
        continue;
      }
      sessionMap.set(terminal.runtime.sessionId, {
        terminal,
        location: record.location,
        terminalName: record.terminalName,
      });
    }

    const persisted = [...sessionMap.values()].filter(hasLivePersistedRuntime);
    cleanup ||= persistentCleanupRequested || persisted.length !== sessionMap.size;
    persistentCleanupRequested = false;
    persistentSessionRecords.clear();
    for (const entry of persisted) {
      persistentSessionRecords.set(entry.terminal.runtime.sessionId, entry);
    }

    const snapshots = persisted.filter(entry => !entry.runtimeOnly);
    if (snapshots.length || cleanup || persistentRegistry.hasLegacyPersistence || persistentRegistry.cleanupRetryable) {
      if (!await persistentRegistry.save(snapshots, canContinue)) {
        if (cleanup && deferred) persistentCleanupRequested = true;
        return;
      }
    }
    savedPersistenceGeneration = generation;
    for (const [terminal, revision] of revisions) savedPersistenceRevisions.set(terminal, revision);
  } finally {
    if (automatic) automaticPersistenceInProgress = false;
  }
}
