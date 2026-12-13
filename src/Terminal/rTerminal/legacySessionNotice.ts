import { WindowsRuntimeSelection } from "../../Runtime/sessions/windowsRuntimeSelection";
import * as vscode from "vscode";
import { BACKEND_PROTOCOL_VERSION } from "../../Runtime/backend/backendProtocol";
import { closeLegacySession } from "../../Runtime/sessions/legacySession";
import { retryNativeHost } from "../../Runtime/sessions/sessionFailure";
import { getPersistedRuntimePid, isProcessAlive, type LegacyConsoleRecord, type LegacyShutdownBatch, type PersistentSessionStorage } from "../../Runtime/sessions/persistentSessionRegistry";

type LegacySessionRegistry = Pick<PersistentSessionStorage, "legacySessions" | "forgetLegacySession" | "resolveLegacySession"> & {
  readonly nativeHelper?: string;
  readonly failure?: PersistentSessionStorage["failure"];
};

const CLOSE = "Close Old Session";
const MESSAGE = "The R Console connection protocol has changed. Older sessions cannot reconnect. Close old sessions now, or leave them running and start a new R Console.";

function changedRuntime(entry: LegacyConsoleRecord): boolean {
  return entry.terminal.runtime.protocolVersion === BACKEND_PROTOCOL_VERSION;
}

function label(entry: LegacyConsoleRecord): string {
  return `R Console (${getPersistedRuntimePid(entry.terminal) ?? "unknown PID"})`;
}

function processDescription(entry: LegacyConsoleRecord): string {
  const pid = getPersistedRuntimePid(entry.terminal);
  return pid ? `Recorded PID ${pid}: ${isProcessAlive(pid) ? "running" : "not running"}` : "No recorded PID";
}

export async function manageLegacySessions(
  registry: LegacySessionRegistry,
  entries: LegacyConsoleRecord[] = registry.legacySessions
): Promise<void> {
  if (!entries.length) return;
  let message = MESSAGE;
  if (entries.some(changedRuntime)) {
    const reason = entries.every(changedRuntime) ? "The R Console runtime has changed."
      : "Older sessions use an incompatible runtime or connection protocol.";
    message = `${reason} These sessions cannot reconnect. Closing may run R shutdown hooks. Close them now or leave them running and start a new R Console.`;
  }
  const action = await vscode.window.showWarningMessage(message, CLOSE, "Cancel");
  if (action !== CLOSE) return;
  const selected = entries.length === 1 ? entries : (await vscode.window.showQuickPick(
    entries.map((entry) => ({
      label: label(entry), description: processDescription(entry),
      picked: true,
      entry,
    })), { placeHolder: "Select the old R Console sessions to close", canPickMany: true, ignoreFocusOut: true }
  ))?.map((item) => item.entry);
  if (!selected?.length) return;

  const batch: LegacyShutdownBatch = { selected };
  if (process.platform === "win32" && registry.nativeHelper) {
    const selection = new WindowsRuntimeSelection(registry.nativeHelper, "shutdown");
    await Promise.all(selected.map(entry => closeSelectedLegacySession(registry, entry, selection, batch)));
  } else for (const entry of selected) await closeSelectedLegacySession(registry, entry, undefined, batch);
}

const closing = new Map<string, Promise<void>>();
const confirming = new Set<string>();

/** The caller has already obtained explicit shutdown confirmation. */
export async function closeSelectedLegacySession(registry: LegacySessionRegistry, entry: LegacyConsoleRecord,
  selection?: WindowsRuntimeSelection, batch?: LegacyShutdownBatch): Promise<void> {
  const id = entry.terminal.runtime.sessionId;
  const pending = closing.get(id);
  if (pending) return pending;
  const close = async () => {
    let stopped = false;
    try {
      const release = selection?.retain();
      let shutdown: Promise<void>;
      try { shutdown = closeLegacySession(await registry.resolveLegacySession(entry, batch), registry.nativeHelper, selection); }
      finally { release?.(); }
      await shutdown;
      stopped = true;
      if (!await registry.forgetLegacySession(entry, false)) {
        throw registry.failure ?? new Error("Saved-file cleanup is pending. Retry through Manage Persistent Sessions.");
      }
    } catch (error) {
      const result = stopped ? `${label(entry)} has stopped; saved-file cleanup is pending.` : `Could not close ${label(entry)}:`;
      void vscode.window.showErrorMessage(`${result} ${error instanceof Error ? error.message : String(error)}`);
    }
  };
  const operation = process.platform === "win32" && registry.nativeHelper
    ? retryNativeHost(registry.nativeHelper, close) : close();
  closing.set(id, operation);
  try { await operation; }
  finally { closing.delete(id); }
}

/** A surviving old console view can request shutdown, never reattachment. */
export async function closeLegacyConsoleView(registry: LegacySessionRegistry, pid: number | undefined): Promise<void> {
  if (pid === undefined) return;
  const matches = registry.legacySessions.filter(entry => getPersistedRuntimePid(entry.terminal) === pid);
  if (matches.length !== 1) return;
  const entry = matches[0];
  const id = entry.terminal.runtime.sessionId;
  if (closing.has(id) || confirming.has(id)) return;
  confirming.add(id);
  try {
    const action = await vscode.window.showWarningMessage(
      `Close old ${label(entry)} permanently? This session cannot be reattached with the installed R Console.`,
      { modal: true }, CLOSE);
    if (action === CLOSE) await closeSelectedLegacySession(registry, entry);
  } finally { confirming.delete(id); }
}
