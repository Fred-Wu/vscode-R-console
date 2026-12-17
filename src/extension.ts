import { PipeSecuritySelection, type PipeMember } from "./Runtime/sessions/windowsHelper";
import type { WindowsRuntimeSelection } from "./Runtime/sessions/windowsRuntimeSelection";
import { windowsAttachmentOptions, type RTerminalOptions } from "./Terminal/rTerminal/options";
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
  PersistentSessionStorage,
  getPersistentSessionRegistryPath,
  getPersistedRuntimePid,
  hasLivePersistedRuntime,
  isProcessAlive,
  runtimeOnlyTerminal,
  type LegacyConsoleRecord,
  type LegacyShutdownBatch,
  type PersistedConsoleRecord,
  type TerminalContext,
} from "./Runtime/sessions/persistentSessionRegistry";
import { manageLegacySessions, closeLegacyConsoleView, closeSelectedLegacySession } from "./Terminal/rTerminal/legacySessionNotice";
import { readSessionRegistryKey } from "./Runtime/sessions/sessionRegistryKey";
import { ReplayLifecycle, DEACTIVATION_BUDGET_MS, beforeDeadline } from "./Runtime/sessions/replayLifecycle";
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
  pendingClose?: Promise<boolean>;
  cleanupStartupRegistration?: () => Promise<void>;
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
  action: "attach" | "attachAll" | "detach" | "detachAll" | "close" | "closeAll" | "refresh" | "retryCleanup";
};

type ManagedSessionPick<T extends ManagedSession> = vscode.QuickPickItem & {
  session: T;
};

const terminalToRecord: Map<vscode.Terminal, ConsoleRecord> = new Map();
const rTerminalToRecord: Map<RTerminal, ConsoleRecord> = new Map();
const pidToRecord: Map<number, ConsoleRecord> = new Map();
const sessionToRecord = new Map<string, ConsoleRecord>();
const editorTabToRecord: Map<vscode.Tab, ConsoleRecord> = new Map();
const persistentSessionRecords: Map<string, PersistedConsoleRecord> = new Map();
const attachmentFailures = new Map<string, Extract<AttachmentResult, { status: "failed" }>>();
const attachmentOperations = new Map<string, { controller: AbortController; promise: Promise<AttachmentResult> }>();
const permanentClosures = new Map<string, Promise<void>>();
type RecoveryReview = { action: "retry" | "close"; sessionIds: string[] };
const pendingTerminalCleanups = new Set<Promise<void>>();
const closeConfirmationInProgress = new WeakSet<ConsoleRecord>();
const ignoredTerminalCloseEvents = new WeakSet<vscode.Terminal>();
const R_CONSOLE_PID_LABEL_PATTERN = /^R Console \((\d+)\)$/;
const R_CONSOLE_ACTIVE_CONTEXT = "rConsole.consoleActive";
let extensionBaseUri: vscode.Uri | undefined;
let persistentRegistry: PersistentSessionStorage | undefined;
let extensionHostDeactivating = false;
let replayLifecycle = createReplayLifecycle();

function createReplayLifecycle(): ReplayLifecycle {
  return new ReplayLifecycle(hasLivePersistedRuntime, () => {
    void vscode.window.showErrorMessage("R Console could not finish saving optional console replay. The R session remains available.");
  });
}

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
    readSessionRegistryKey,
    message => { void vscode.window.showErrorMessage(message); },
    getBundledRustSidecarPath(context.extensionUri.fsPath), undefined, context.workspaceState, process.platform === "win32");
  persistentSessionRecords.clear();
  replayLifecycle = createReplayLifecycle();
  context.subscriptions.push(
    vscode.commands.registerCommand("r-console.createTerminal", () => {
      void createRTerminal(context);
    }),
    vscode.commands.registerCommand("r-console.createTerminalSide", () => {
      void createRTerminal(context, { inSideEditor: true });
    }),
    vscode.commands.registerCommand("r-console.createTerminalWithExternalMath", () =>
      createRTerminal(context, { externalMath: true })
    ),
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
  void checkSessionsAtStartup(persistentRegistry, context);
}

async function checkSessionsAtStartup(registry: PersistentSessionStorage, context: vscode.ExtensionContext): Promise<void> {
  try {
    const sessions = await discoverManagedPersistentSessions();
    if (extensionHostDeactivating || persistentRegistry !== registry) return;
    if (!registry.discovery.complete) {
      const detail = registry.discovery.failure ? ` ${registry.discovery.failure.message}` : "";
      void vscode.window.showErrorMessage(`Could not check all running R Console sessions.${detail} Open Manage Persistent Sessions and select Refresh to retry.`);
    }
    const entries = registry.legacySessions;
    const changed = sessions.filter(isCompatibleSession).filter(session => session.entry.runtimeChanged);
    await Promise.all([
      entries.length ? manageLegacySessions(registry, entries) : undefined,
      changed.length ? offerRuntimeUpdate(changed, registry, context) : undefined,
    ]);
  } catch (error) {
    if (extensionHostDeactivating || persistentRegistry !== registry) return;
    const failure = sessionFailure(error, "read", error instanceof SyntaxError ? "invalid" : "file");
    void vscode.window.showErrorMessage(`Could not check older R Console sessions. ${failure.message} Open Manage Persistent Sessions to retry.`);
  }
}

async function offerRuntimeUpdate(sessions: ManagedPersistentSession[], registry: PersistentSessionStorage,
  context: vscode.ExtensionContext): Promise<void> {
  const single = sessions.length === 1;
  const close = single ? "Close Session" : "Close Sessions…";
  const action = await vscode.window.showInformationMessage(
    "The R Console runtime has been updated. We recommend closing " +
    (single ? `R Console (${sessions[0].pid}) and starting a new session`
      : `the ${sessions.length} sessions using the previous runtime and starting new ones`) +
    " to get bug fixes and new features. You can still reattach and keep working.",
    "Keep Running", close);
  if (action !== close || extensionHostDeactivating || persistentRegistry !== registry) return;
  // Either the notice or the picker can remain open while the user reattaches.
  const stillDetached = ({ sessionId, pid }: ManagedPersistentSession) => {
    const current = selectedSession(sessionId);
    return current && current.pid === pid && current.entry.runtimeChanged && !current.attached && !attachmentOperations.has(sessionId);
  };
  const selected = single ? sessions : await pickPersistentSessions(
    sessions.filter(stillDetached), "Select R Console sessions to close permanently", true);
  if (extensionHostDeactivating || persistentRegistry !== registry) return;
  const confirmed = selected.filter(stillDetached);
  if (confirmed.length) await closeConfirmedSessions(confirmed, context);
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
  { inSideEditor, externalMath }: { inSideEditor?: boolean; externalMath?: boolean } = {}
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

  const options = resolveRTerminalOptions(externalMath);
  if (!options) {
    return;
  }

  const rTerminal = new RTerminal(options, context.extensionPath, undefined, undefined, {
    folder: context.globalStorageUri.fsPath,
    state: context.globalState,
  }, undefined, (runtime, deadline) => {
    const registry = persistentRegistry;
    if (!registry) return Promise.reject(new Error("Session registration storage is unavailable"));
    const registration = registry.registerRuntime(runtime, options, deadline);
    // Registration may create the replay file before the first authenticated prompt.
    record.cleanupStartupRegistration = async () => {
      await registration.catch(() => {});
      await registry.removeEndedSession({ terminal: { runtime } });
    };
    return registration;
  });
  const record = createConsoleRecord(
    rTerminal,
    inSideEditor
      ? { kind: "editor", viewColumn: vscode.ViewColumn.Beside }
      : { kind: "panel" },
    true
  );

  attachTerminal(record);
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
}

function consoleViewName(record: ConsoleRecord): string | undefined {
  return record.location.kind === "editor" && record.terminalName
    ? record.terminalName
    : record.terminal?.name ?? record.terminalName;
}

function customConsoleName(name: string | undefined): string | undefined {
  return name && !isDefaultRuntimeTerminalName(name) ? name : undefined;
}

function captureCustomConsoleName(record: ConsoleRecord): string | undefined {
  const terminalName = consoleViewName(record);
  if (terminalName) {
    record.rTerminal.preserveTerminalName(terminalName);
  }
  record.terminalName = customConsoleName(terminalName);
  return record.terminalName;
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
  if (review && (review.action === "retry" || review.action === "close") && Array.isArray(review.sessionIds)) {
    const failed = selectedSessions(review.sessionIds).filter(currentAttachmentFailure);
    const selected = await pickPersistentSessions(failed,
      review.action === "retry" ? "Review failed sessions to retry" : "Review failed R runtimes to close permanently", true);
    // Revalidate after the review; a background success must never be closed by a stale notification.
    const remaining = selectedSessions(selected.map(session => session.sessionId)).filter(currentAttachmentFailure);
    if (remaining.length) {
      if (review.action === "retry") await attachPersistentSessions(remaining, context);
      else await closePersistentSessions(remaining, context, true);
    }
    return;
  }
  let sessions = await discoverManagedPersistentSessions();
  if (showPersistentSessionStatus(sessions)) return;
  while (true) {
    const compatible = sessions.filter(isCompatibleSession);
    const action = await pickManageAction(sessions);
    if (!action) {
      return;
    }

    if (action.action === "retryCleanup" && persistentRegistry) {
      await cleanupPersistentSessions(true);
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
      await detachPersistentSessions(compatible.filter((session) => session.attached));
      return;
    }

    if (action.action === "detach") {
      const selected = await pickPersistentSessions(
        compatible.filter((session) => session.attached),
        "Select persistent R console sessions to detach"
      );
      if (selected.length > 0) {
        await detachPersistentSessions(selected);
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
        const previous = persistentSessionRecords.get(id);
        // Discovery refreshes the runtime metadata. This window owns the view name and location.
        const sameRuntime = previous && getPersistedRuntimePid(previous.terminal) === getPersistedRuntimePid(entry.terminal);
        persistentSessionRecords.set(id, sameRuntime
          ? { ...entry, location: previous.location, terminalName: previous.terminalName }
          : entry);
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
  if (persistentRegistry?.discovery.complete === false || persistentRegistry?.cleanupRetryable || persistentRegistry?.hasPendingCleanup) return false;
  void vscode.window.showInformationMessage("No persistent R Console sessions were found for this workspace.");
  return true;
}

function refreshManagedPersistentSessions(): ManagedPersistentSession[] {
  prunePersistentSessionRegistry();
  return collectManagedPersistentSessions();
}

function attachedSession(record: ConsoleRecord): ManagedPersistentSession | undefined {
  if (!record.rTerminal.isRunning()) return;
  const metadata = record.rTerminal.getPersistentSessionMetadata();
  const sessionId = metadata?.runtime.sessionId ?? record.sessionId;
  if (!sessionId) return;
  const terminal = metadata ? runtimeOnlyTerminal(metadata) : persistentSessionRecords.get(sessionId)?.terminal;
  if (!terminal) return;
  const entry: PersistedConsoleRecord = {
    terminal, location: record.location, terminalName: customConsoleName(consoleViewName(record)),
    runtimeOnly: true,
  };
  record.sessionId = sessionId;
  sessionToRecord.set(sessionId, record);
  persistentSessionRecords.set(sessionId, entry);
  return managedSession(entry, record);
}

function managedSession(entry: PersistedConsoleRecord, attachedRecord?: ConsoleRecord): ManagedPersistentSession {
  return { sessionId: entry.terminal.runtime.sessionId, entry, pid: getPersistedRuntimePid(entry.terminal),
    attached: !!attachedRecord, attachedRecord };
}

function selectedSession(id: string): ManagedPersistentSession | undefined {
  const entry = persistentSessionRecords.get(id);
  if (!entry) return;
  const record = sessionToRecord.get(id);
  return managedSession(entry, record?.rTerminal.isRunning() ? record : undefined);
}

function selectedSessions(ids: string[]): ManagedPersistentSession[] {
  const selected: ManagedPersistentSession[] = [];
  for (const id of new Set(ids)) {
    const session = selectedSession(id);
    if (session) selected.push(session);
  }
  return selected;
}

function collectManagedPersistentSessions(): ManagedPersistentSession[] {
  const sessions = new Map<string, ManagedPersistentSession>();
  for (const [id, entry] of persistentSessionRecords) sessions.set(id, managedSession(entry));
  for (const record of rTerminalToRecord.values()) {
    const session = attachedSession(record);
    if (session) sessions.set(session.sessionId, session);
  }

  return [...sessions.values()]
    .filter((session) => hasLivePersistedRuntime(session.entry))
    .sort((left, right) => formatManagedSessionLabel(left).localeCompare(formatManagedSessionLabel(right)));
}

function prunePersistentSessionRegistry(): void {
  let removed = false;
  for (const [sessionId, entry] of persistentSessionRecords) {
    if (!hasLivePersistedRuntime(entry)) {
      persistentSessionRecords.delete(sessionId);
      replayLifecycle.forget(sessionId);
      removed = true;
    }
  }
  if (removed && !extensionHostDeactivating) void cleanupPersistentSessions();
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

  if (persistentRegistry?.cleanupRetryable || persistentRegistry?.hasPendingCleanup) {
    actions.push({ label: "Retry Cleanup", action: "retryCleanup",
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
  const failure = attachmentFailures.get(session.sessionId);
  return failure && hasLivePersistedRuntime(session.entry) ? failure : undefined;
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
  const unique = selectedSessions(sessions.map(session => session.sessionId));
  let completed: ManagedPersistentSession[] = [];
  const reports: Promise<void>[] = [];
  const reportCompleted = (session: ManagedPersistentSession): void => {
    completed.push(session);
    if (completed.length !== 1) return;
    // Coalesce results from the same turn without waiting for busy R sessions.
    queueMicrotask(() => {
      const batch = completed;
      completed = [];
      const report = reportAttachmentFailures(selectedSessions(batch.map(item => item.sessionId)
        .filter(id => !permanentClosures.has(id))));
      // A notification action can reject before other selected sessions settle.
      void report.catch(() => {});
      reports.push(report);
    });
  };
  const registry = persistentRegistry;
  const windows = process.platform === "win32" && registry && !registry.isDisposed;
  const runtime = windows ? registry.runtimeSelection("attach") : undefined;
  const pipes = windows ? new PipeSecuritySelection() : undefined;
  const detached: { session: ManagedPersistentSession; signal: AbortSignal }[] = [];
  let options: Promise<RTerminalOptions | undefined> | undefined;
  let mismatch: Promise<void> | undefined;
  const handleMismatch = async (current: RTerminalOptions) => {
    const currentPath = normalizeRExecutablePathForComparison(current.rPath);
    const changed = detached.filter(({ session, signal }) => !signal.aborted &&
      currentPath !== normalizeRExecutablePathForComparison(session.entry.terminal.options.rPath));
    const answer = await vscode.window.showWarningMessage(
      `A new R version was detected. Close the ${changed.length} selected R session(s) with a different R path, or change the R path setting back.`,
      { modal: true }, "Close R Sessions", "Change R Path");
    if (answer === "Close R Sessions" && registry === persistentRegistry && !extensionHostDeactivating) {
      await closeConfirmedSessions(changed.filter(item => !item.signal.aborted).map(item => item.session), context);
    } else if (answer === "Change R Path") {
      await vscode.commands.executeCommand("workbench.action.openSettings", "r.executablePath");
    }
  };
  await Promise.all(unique.map(async session => {
    if (permanentClosures.has(session.sessionId)) return;
    const pending = attachmentOperations.get(session.sessionId);
    if (pending) { await pending.promise; return; }
    attachmentFailures.delete(session.sessionId);
    const controller = new AbortController();
    const pipe = pipes?.member(controller.signal);
    const attach = () => attachPersistentSession(session, context, controller.signal, {
      selection: runtime, pipe,
      resolveOptions: () => {
        detached.push({ session, signal: controller.signal });
        return options ??= windows ? windowsAttachmentOptions() : Promise.resolve().then(() => resolveRTerminalOptions());
      },
      mismatch: current => mismatch ??= handleMismatch(current),
    });
    const promise = (persistentRegistry ? retryNativeHost(persistentRegistry.nativeHelper, attach) : attach()).catch((error): AttachmentResult => ({
      status: "failed", stage: "runtime", message: error instanceof Error ? error.message : String(error),
    }));
    const operation = { controller, promise };
    attachmentOperations.set(session.sessionId, operation);
    try {
      const result = await promise;
      if (controller.signal.aborted) return;
      if (result.status === "failed") attachmentFailures.set(session.sessionId, result);
    } finally {
      pipe?.finish();
      if (attachmentOperations.get(session.sessionId) === operation) attachmentOperations.delete(session.sessionId);
      if (!controller.signal.aborted && session.attachedRecord) session.attachedRecord.rTerminal.attachment.managed = false;
    }
    reportCompleted(session);
  }));
  await Promise.all(reports);
}

async function attachPersistentSession(session: ManagedPersistentSession, context: vscode.ExtensionContext,
  signal: AbortSignal,
  operation: {
    selection?: WindowsRuntimeSelection;
    pipe?: PipeMember;
    resolveOptions: () => Promise<RTerminalOptions | undefined>;
    mismatch: (options: RTerminalOptions) => Promise<void>;
  }): Promise<AttachmentResult> {
  const { selection, pipe } = operation;
  const registry = persistentRegistry;
  if (!registry) return { status: "cancelled" };
  const isCurrent = () => !signal.aborted && !extensionHostDeactivating && persistentRegistry === registry && !registry.isDisposed;
  if (!isCurrent()) return { status: "cancelled" };
  if (session.attachedRecord) {
    revealConsoleRecord(session.attachedRecord);
    const terminal = session.attachedRecord.rTerminal;
    if (terminal.attachment.state === "pending") return terminal.attachment.result;
    if (terminal.attachment.failure?.stage === "vscode-r") return terminal.retrySessionAttachment(pipe);
    return { status: "ready" };
  }
  if (!hasLivePersistedRuntime(session.entry)) {
    persistentSessionRecords.delete(session.sessionId);
    replayLifecycle.forget(session.sessionId);
    await persistentRegistry?.removeEndedSession(session.entry);
    return { status: "cancelled" };
  }
  const currentOptions = await operation.resolveOptions();
  if (!currentOptions || !isCurrent()) {
    return { status: "cancelled" };
  }
  const persistedOptions = session.entry.terminal.options;
  const rPathChanged =
    normalizeRExecutablePathForComparison(currentOptions.rPath) !==
    normalizeRExecutablePathForComparison(persistedOptions.rPath);
  if (rPathChanged) {
    pipe?.finish();
    await operation.mismatch(currentOptions);
    return { status: "cancelled" };
  }

  const options = {
    ...currentOptions,
    env: { ...currentOptions.env },
    vscodeR: { ...currentOptions.vscodeR },
    ...persistedOptions,
    rArgs: [...persistedOptions.rArgs],
  };

  let preparedConnection;
  let entry = session.entry;
  registry.retryRegistration(entry);
  try {
    if (process.platform === "win32") {
      const prepared = await registry.prepareReattachment(entry, isCurrent, selection, signal);
      entry = prepared.entry;
      preparedConnection = prepared.connection;
    } else entry = await registry.restoreReplay(entry, undefined, signal);
  } catch (error) {
    if (!isCurrent()) return { status: "cancelled" };
    throw error;
  }

  let handedOff = false;
  try {
    if (!isCurrent()) return { status: "cancelled" };
    const terminalName =
      entry.terminalName &&
      !isDefaultRuntimeTerminalName(entry.terminalName)
        ? entry.terminalName
        : undefined;
    const attachment = new SessionAttachment(true);
    attachment.pipe = pipe;
    attachment.onRuntimeReady = () => {
      if (!isCurrent()) return;
      attachment.onRuntimeReady = undefined;
      replayLifecycle.forget(session.sessionId);
      if (persistentRegistry) trackTerminalCleanup(persistentRegistry.clearReplay(session.entry));
    };
    const rTerminal = new RTerminal(
      options,
      context.extensionPath,
      entry.terminal,
      terminalName,
      { folder: context.globalStorageUri.fsPath, state: context.globalState },
      attachment,
      undefined,
      preparedConnection
    );
    const record = createConsoleRecord(rTerminal, entry.location);
    session.attachedRecord = record;
    session.attached = true;
    record.terminalName = terminalName;
    record.sessionId = session.sessionId;
    sessionToRecord.set(session.sessionId, record);
    attachTerminal(record, true);
    handedOff = true;
    return attachment.result;
  } finally {
    preparedConnection?.credential.fill(0);
    if (!handedOff) preparedConnection?.release();
  }
}

async function detachPersistentSessions(sessions: readonly ManagedPersistentSession[]): Promise<void> {
  for (const session of sessions) {
    if (permanentClosures.has(session.sessionId)) continue;
    attachmentOperations.get(session.sessionId)?.controller.abort();
    const record = sessionToRecord.get(session.sessionId);
    if (record) detachConsoleRecord(record);
  }
  await flushPendingReplay();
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

  if (persistedTerminal !== "pending") {
    capturePersistentReplay({ terminal: persistedTerminal, location, terminalName });
  }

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
  const liveSessions = sessions.filter(session => session.incompatible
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

  await closeConfirmedSessions(liveSessions, context, failedOnly);
}

async function closeConfirmedSessions(sessions: readonly ManagedSession[], context?: vscode.ExtensionContext, failedOnly = false): Promise<void> {
  const registry = persistentRegistry;
  if (!registry || registry.isDisposed || extensionHostDeactivating) return;
  await retryNativeHost(registry.nativeHelper, async () => {
    const selection = process.platform === "win32" ? registry.runtimeSelection("shutdown") : undefined;
    const batch: LegacyShutdownBatch = { selected: sessions.filter(session => session.incompatible).map(session => session.entry) };
    const tasks: Promise<void>[] = [];
    for (const previous of sessions) {
      const id = previous.sessionId;
      const pending = permanentClosures.get(id);
      if (pending) { tasks.push(pending); continue; }
      const session = selectedSession(id) ??
        (previous.incompatible && previous.pid && isProcessAlive(previous.pid) ? previous : undefined);
      if (!session || session.pid !== getPersistedRuntimePid(previous.entry.terminal) ||
          !!previous.incompatible !== !!session.incompatible ||
          (!session.incompatible && !hasLivePersistedRuntime(session.entry)) ||
          (failedOnly && (session.incompatible || !currentAttachmentFailure(session)))) continue;
      attachmentOperations.get(id)?.controller.abort();
      replayLifecycle.cancelSave(id);
      const release = !session.incompatible ? registry.beginClose(session.entry) : undefined;
      const terminal = !session.incompatible ? session.attachedRecord?.rTerminal : undefined;
      terminal?.attachment.beginClose();
      // Claim every selected identity before any asynchronous shutdown begins.
      const work = Promise.resolve().then(async () => {
        if (persistentRegistry !== registry || registry.isDisposed) return;
        if (session.incompatible) await closeSelectedLegacySession(registry, session.entry, selection, batch);
        else if (session.attachedRecord) {
          await shutDownConsoleRecord(session.attachedRecord, selection);
        } else if (context) await closeDetachedPersistentSession(session, context, selection);
      }).finally(() => {
        terminal?.attachment.endClose(terminal.isRunning());
        release?.();
        permanentClosures.delete(id);
      });
      permanentClosures.set(id, work);
      tasks.push(work);
    }
    await Promise.all(tasks);
  });
}

async function closeDetachedPersistentSession(
  session: ManagedPersistentSession,
  context: vscode.ExtensionContext,
  selection?: WindowsRuntimeSelection
): Promise<void> {
  const backend = createRuntimeBackend(context.extensionPath);
  if (!backend) {
    void vscode.window.showErrorMessage("R Console sidecar backend not found; detached sessions could not be closed.");
    return;
  }

  try {
    const handle = backend.reconnect(session.entry.terminal.runtime);
    await backend.closeAndWait(handle, selection);
    disposeVscodeRIntegrationForRuntimeSession(session.sessionId);
    persistentSessionRecords.delete(session.sessionId);
    replayLifecycle.forget(session.sessionId);
    attachmentFailures.delete(session.sessionId);
    await persistentRegistry?.removeEndedSession(session.entry);
  } catch (error) {
    void vscode.window.showErrorMessage(`Could not close ${formatManagedSessionLabel(session)}: ${String(error)}. Its session record has been kept.`);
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
  });
  rTerminal.requestPermanentClose = async () => { await closeConsoleRecordPermanently(record); };

  if (newSession) rTerminal.attachment.onRuntimeReady = () => {
    if (attachedSession(record)) record.cleanupStartupRegistration = undefined;
    rTerminal.attachment.onRuntimeReady = undefined;
  };
  const cleanupEndedSessions = (): void => {
    if (!newSession || !rTerminal.attachment.runtimeReady) return;
    newSession = false;
    void cleanupPersistentSessions(true);
  };
  rTerminal.attachment.onReady = () => {
    cleanupEndedSessions();
    const id = record.sessionId ?? attachedSession(record)?.sessionId;
    if (id) attachmentFailures.delete(id);
  };
  rTerminal.attachment.onFailure = failure => {
    cleanupEndedSessions();
    const session = attachedSession(record);
    const id = session?.sessionId ?? getPersistentSessionIdForRecord(record);
    if (!id) {
      void vscode.window.showErrorMessage(failure.message);
      return;
    }
    attachmentFailures.set(id, failure);
    const current = session ?? selectedSession(id);
    if (current) void reportAttachmentFailures([current]);
    else void vscode.window.showErrorMessage(failure.message);
  };
  rTerminalToRecord.set(rTerminal, record);
  updateConsoleRecordPid(record, rTerminal.getPid());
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
    if (pidToRecord.get(record.pid) === record) pidToRecord.delete(record.pid);
  }

  record.pid = pid;

  if (typeof pid === "number" && Number.isFinite(pid) && pid > 0) {
    pidToRecord.set(pid, record);
    syncConsoleRecordLocationFromTabs(record);
  }
}

function detachTerminalFromRecord(
  record: ConsoleRecord,
  terminal: vscode.Terminal
): void {
  terminalToRecord.delete(terminal);
  if (record.terminal === terminal) {
    record.terminal = undefined;
  }
}

function disposeConsoleRecord(record: ConsoleRecord): void {
  if (record.sessionId && sessionToRecord.get(record.sessionId) === record) sessionToRecord.delete(record.sessionId);
  if (typeof record.pid === "number") {
    if (pidToRecord.get(record.pid) === record) pidToRecord.delete(record.pid);
  }
  record.pid = undefined;
  record.pidSubscription.dispose();
  record.rTerminal.attachment.onFailure = undefined;
  record.rTerminal.attachment.onReady = undefined;
  record.rTerminal.attachment.onRuntimeReady = undefined;
  record.rTerminal.requestPermanentClose = undefined;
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
}

async function closeConsoleRecordPermanently(record: ConsoleRecord): Promise<boolean> {
  if (record.pendingClose) return record.pendingClose;
  const pending = record.sessionId && permanentClosures.get(record.sessionId);
  if (pending) {
    await pending;
    return !rTerminalToRecord.has(record.rTerminal);
  }
  const session = rTerminalToRecord.has(record.rTerminal) ? attachedSession(record) : undefined;
  if (session && persistentRegistry) {
    await closeConfirmedSessions([session]);
    return !rTerminalToRecord.has(record.rTerminal);
  }
  const closing = shutDownConsoleRecord(record).finally(() => { record.pendingClose = undefined; });
  record.pendingClose = closing;
  trackTerminalCleanup(closing.then(() => {}));
  return closing;
}

async function shutDownConsoleRecord(record: ConsoleRecord, selection?: WindowsRuntimeSelection): Promise<boolean> {
  const terminalToDispose = record.terminal;
  const entry = record.sessionId && persistentSessionRecords.get(record.sessionId);
  try {
    await record.rTerminal.forceClose(selection);
  } catch (error) {
    void vscode.window.showErrorMessage(`Could not close R Console: ${String(error)}. Its session record has been kept.`);
    return false;
  }
  forgetPersistentSessionForRecord(record);
  disposeConsoleRecord(record);
  if (terminalToDispose) {
    terminalToDispose.dispose();
  }
  if (record.cleanupStartupRegistration) await record.cleanupStartupRegistration();
  else if (entry) await persistentRegistry?.removeEndedSession(entry);
  return true;
}

function forgetPersistentSessionForRecord(record: ConsoleRecord): void {
  const sessionId = getPersistentSessionIdForRecord(record);
  if (sessionId) {
    persistentSessionRecords.delete(sessionId);
    replayLifecycle.forget(sessionId);
    attachmentFailures.delete(sessionId);
  }
}

function getPersistentSessionIdForRecord(record: ConsoleRecord): string | undefined {
  return record.sessionId ?? record.rTerminal.getPersistentSessionMetadata()?.runtime.sessionId;
}

function reattachRunningTerminal(record: ConsoleRecord): void {
  record.rTerminal.reattachToNewTerminal(record.terminalName);
  attachTerminal(record, true);
}

async function handleRunningConsoleClose(record: ConsoleRecord): Promise<void> {
  if (closeConfirmationInProgress.has(record)) {
    return;
  }

  const closing = record.pendingClose ?? (record.sessionId && permanentClosures.get(record.sessionId));
  if (!closing && !record.rTerminal.requiresCloseConfirmation()) {
    const id = getPersistentSessionIdForRecord(record);
    const saved = id && persistentSessionRecords.get(id);
    // A broken connection is not a confirmed process exit.
    const ended = saved ? !hasLivePersistedRuntime(saved) :
      typeof record.pid === "number" ? !isProcessAlive(record.pid) : Boolean(id);
    if (ended) forgetPersistentSessionForRecord(record);
    trackTerminalCleanup(record.rTerminal.dispose());
    disposeConsoleRecord(record);
    if (ended && saved) await persistentRegistry?.removeEndedSession(saved);
    return;
  }

  closeConfirmationInProgress.add(record);
  try {
    if (closing) {
      await closing;
      return;
    }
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
    if (!extensionHostDeactivating && !record.terminal && rTerminalToRecord.has(record.rTerminal) && record.rTerminal.isRunning()) {
      reattachRunningTerminal(record);
    }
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
  for (const { controller } of attachmentOperations.values()) controller.abort();
  const deadline = Date.now() + DEACTIVATION_BUDGET_MS;
  const replay = persistPersistentSessions(deadline);
  for (const record of new Set(rTerminalToRecord.values())) {
    record.pidSubscription.dispose();
    record.rTerminal.attachment.onFailure = undefined;
    record.rTerminal.attachment.onReady = undefined;
    record.rTerminal.attachment.onRuntimeReady = undefined;
    trackTerminalCleanup(record.rTerminal.dispose());
  }
  terminalToRecord.clear();
  rTerminalToRecord.clear();
  pidToRecord.clear();
  sessionToRecord.clear();
  editorTabToRecord.clear();
  await beforeDeadline(Promise.allSettled([replay, ...permanentClosures.values(), ...pendingTerminalCleanups, disposeHistoryWorker()]), deadline);
  persistentRegistry?.dispose();
  persistentRegistry = undefined;
  disposeConsoleLspOutputChannel();
}

async function cleanupPersistentSessions(retry = false): Promise<void> {
  try { await persistentRegistry?.cleanup(retry); }
  catch (error) {
    void vscode.window.showErrorMessage(sessionFailure(error, "cleanup").message);
  }
}

/** Keep scrollback in the pending save. The session manager only needs runtime and view metadata. */
function capturePersistentReplay(entry: PersistedConsoleRecord): void {
  persistentSessionRecords.set(entry.terminal.runtime.sessionId, {
    ...entry, terminal: runtimeOnlyTerminal(entry.terminal), runtimeOnly: true,
  });
  replayLifecycle.capture(entry);
}

/** Only detach and graceful deactivation flush captured replay. */
function flushPendingReplay(deadline?: number): Promise<void> {
  const registry = persistentRegistry;
  if (!registry) return Promise.resolve();
  return replayLifecycle.flush((entries, canContinue) => registry.save(entries, canContinue), deadline);
}

/** Called only on extension deactivation (restart, reload or shutdown). */
async function persistPersistentSessions(deadline = Date.now() + DEACTIVATION_BUDGET_MS): Promise<void> {
  for (const record of new Set(rTerminalToRecord.values())) {
    if (!record.rTerminal.isRunning() || record.rTerminal.attachment?.runtimeReady === false ||
        (record.sessionId && permanentClosures.has(record.sessionId))) continue;
    if (Date.now() >= deadline) {
      void vscode.window.showErrorMessage("R Console could not capture all optional console replay before shutdown. The R sessions remain available.");
      break;
    }
    try {
      const terminalName = captureCustomConsoleName(record);
      const terminal = record.rTerminal.exportPersistentState();
      if (!terminal) continue;
      capturePersistentReplay({ terminal, location: record.location, terminalName });
    } catch {
      void vscode.window.showErrorMessage("R Console could not capture optional console replay. The R session remains available.");
    }
  }
  await flushPendingReplay(deadline);
}
