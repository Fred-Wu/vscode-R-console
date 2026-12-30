import type { SessionAttachment } from "../../Runtime/sessions/sessionAttachment";
import { retryNativeHost, SessionFailure } from "../../Runtime/sessions/sessionFailure";
import * as vscode from "vscode";
import * as fs from "fs";
import * as path from "path";
import { stripCommentLines } from "../../Language/syntax/parser";
import {
  type BackendControlEvent,
  type BackendDialogRequest,
  BackendFrameSizeError,
  MAX_BACKEND_FRAME_BYTES,
} from "../../Runtime/backend/backendProtocol";
import {
  getBundledRustSidecarPath,
  resolveRustSidecarPath,
  RuntimeBackend,
  type RuntimeSessionHandle,
  RustSidecarRuntimeBackend,
  type RegisterRuntime,
} from "../../Runtime/backend/runtimeBackend";
import {
  getVscodeRIntegration,
} from "../../Runtime/VSCR";
import type {
  VscodeRSessionIntegration,
} from "../../Runtime/VSCR";
import { ANSI, stripBracketedPasteMarkers } from "../rendering/ansi";
import { ConsoleSyntax } from "../rendering/consoleSyntax";
import { InputState } from "../input/inputState";
import {
  buildSubmissionRenderPlan,
  getContinuationPromptLength,
} from "../rendering/inputViewport";
import {
  type RTerminalOptions,
} from "./options";
import { Renderer } from "../rendering/renderer";
import { RTermLang } from "./lang";
import {
  configureMainPrompt,
  formatTerminalOutput as formatViewOutput,
} from "./view";

const VSCODE_R_TERMINAL_NAME = "R Console";

type PendingRuntimeRewrite = {
  bareCarriageReturn: boolean;
  clearFrame: {
    text: string;
    endedWithLineFeed: boolean;
  } | null;
};

type Dimensions = {
  columns: number;
  rows: number;
};

export type TerminalMode = "starting" | "ready" | "executing" | "reply" | "closed";

export type Submission = {
  kind: "execute" | "parse" | "edit";
  code: string;
  initialPromptKind: "main" | "cont";
  continuationEdit?: { cursor: number; text: string };
  editCursor?: number;
  parsing?: {
    generation: number;
    refreshWorkspace?: boolean;
    sourceOffset?: number;
    previous?: Promise<void>;
    done?: Promise<void>;
    finish?(): void;
  };
};

const pendingRuntimeRewrites = new WeakMap<RuntimeHost, PendingRuntimeRewrite>();
const latestParsing = new WeakMap<RuntimeHost, NonNullable<Submission["parsing"]>>();
const pendingParseReadiness = new WeakMap<RuntimeHost, { promise: Promise<void>; resolve(): void }>();

function runtimeIsReady(host: RuntimeHost): boolean {
  return host.mode === "ready" && host.promptReady && host.activeSubmission === null;
}

function refreshPromptWorkspace(host: RuntimeHost): void {
  if (!runtimeIsReady(host) || host.promptKind !== "main") return;
  // Parsing may restore an incomplete tail without another prompt event.
  const pending = latestParsing.get(host);
  if (pending?.generation === host.submissionGeneration) pending.refreshWorkspace = true;
  else host.lang.refreshWorkspace();
}

// One lazy waiter per console, shared by readiness and cancellation. No polling
// and no native request (or native timeout) until R can service the check.
export function wakeRuntimeParser(host: RuntimeHost): void {
  const waiting = pendingParseReadiness.get(host);
  pendingParseReadiness.delete(host);
  waiting?.resolve();
}

async function requestRuntimeParseStatus(host: RuntimeHost, code: string): Promise<number> {
  const generation = host.submissionGeneration;
  const process = host.rProcess;
  const backend = host.runtimeBackend;
  for (;;) {
    if (generation !== host.submissionGeneration || process !== host.rProcess ||
      backend !== host.runtimeBackend || host.mode === "closed") {
      throw new Error("R parse check cancelled");
    }
    if (runtimeIsReady(host)) break;
    let waiting = pendingParseReadiness.get(host);
    if (!waiting) {
      let resolve!: () => void;
      const promise = new Promise<void>(done => { resolve = done; });
      waiting = { promise, resolve };
      pendingParseReadiness.set(host, waiting);
    }
    await waiting.promise;
  }
  const result = backend?.requestParseStatus(process, code);
  if (!result) throw new Error("R native parser unavailable");
  return await result;
}

export type RuntimeHost = {
  readonly attachment?: SessionAttachment;
  readonly registerRuntime?: RegisterRuntime;
  options: RTerminalOptions;
  extensionPath: string;
  runtimeBackend: RuntimeBackend | undefined;
  rProcess: RuntimeSessionHandle | null;
  backendChildPid: number | undefined;
  dimensions: Dimensions;
  mode: TerminalMode;
  promptReady: boolean;
  promptKind: "main" | "cont";
  promptVisible: boolean;
  replyPromptText: string;
  pendingPromptToken: boolean;
  pendingInitialPromptGap: boolean;
  submissionPending: boolean;
  awaitingExecutionStart: boolean;
  lastWriteEndedWithNewline: boolean;
  hasReceivedOutput: boolean;
  sessionHostConnected: boolean;
  activeSubmission: Submission | null;
  submissionQueue: Submission[];
  submissionGeneration: number;
  cancelPendingSubmissions(): void;
  historyBrowsing: boolean;
  historyCollapsed: boolean;
  inputState: InputState;
  hasPendingInput?(): boolean;
  syntax: ConsoleSyntax;
  renderer: Renderer;
  lang: RTermLang;
  writeEmitter: vscode.EventEmitter<string>;
  closeEmitter: vscode.EventEmitter<number>;
  nameEmitter: vscode.EventEmitter<string>;
  clearPendingInputFlushTimer(): void;
  clearPromptRenderTimer(): void;
  clearReplyPromptRenderTimer(): void;
  clearPendingConsoleInput(): void;
  captureVisibleInputForReplay(): void;
  sendPendingConsoleInput(kind: "top-level" | "nested"): boolean;
  schedulePrompt(): void;
  scheduleReplyPrompt(): void;
  clearInputRender(): void;
  renderInput(): void;
  recordOutputActivity(): void;
  isSessionProtocolActive(): boolean;
  startNextSubmission(): void;
  finishActiveSubmission(): void;
  getDisplayPid(): number | undefined;
  getTerminalName(): string;
  notifyDisplayPidChanged(): void;
};

export function getRuntimeTerminalName(host: Pick<RuntimeHost, "getDisplayPid">): string {
  const pid = host.getDisplayPid();
  if (typeof pid === "number" && Number.isFinite(pid) && pid > 0) {
    return `${VSCODE_R_TERMINAL_NAME} (${pid})`;
  }
  return VSCODE_R_TERMINAL_NAME;
}

export function isDefaultRuntimeTerminalName(terminalName: string): boolean {
  return (
    terminalName === VSCODE_R_TERMINAL_NAME ||
    /^R Console \(\d+\)$/.test(terminalName)
  );
}

export function updateRuntimeTerminalName(
  host: Pick<
    RuntimeHost,
    "getTerminalName" | "nameEmitter" | "notifyDisplayPidChanged"
  >
): void {
  host.nameEmitter.fire(host.getTerminalName());
  host.notifyDisplayPidChanged();
}

export function createRuntimeBackend(
  extensionPath: string
): RuntimeBackend | undefined {
  const sidecarPath = resolveRustSidecarPath(extensionPath);
  if (sidecarPath) {
    return new RustSidecarRuntimeBackend(sidecarPath);
  }
  return undefined;
}

function vscodeRIntegration(host: RuntimeHost): VscodeRSessionIntegration {
  return getVscodeRIntegration(host);
}

export function setRuntimeVscodeRTerminal(
  host: RuntimeHost,
  terminal: vscode.Terminal | undefined
): void {
  vscodeRIntegration(host).setTerminal(terminal);
}

export function setRuntimeVscodeRSessionActive(
  host: RuntimeHost,
  active: boolean,
  terminal?: vscode.Terminal
): void {
  vscodeRIntegration(host).setActive(active, terminal);
}

export function disposeRuntimeVscodeRIntegrationUi(host: RuntimeHost): void {
  vscodeRIntegration(host).disposeUi();
}

export function closeRuntimeVscodeRIntegration(host: RuntimeHost): void {
  vscodeRIntegration(host).handleRuntimeExit();
}

export function startRuntime(host: RuntimeHost): Promise<void> {
  return retryNativeHost(getBundledRustSidecarPath(host.extensionPath), () => startRuntimeInternal(host));
}

async function startRuntimeInternal(host: RuntimeHost): Promise<void> {
  if (host.attachment && host.attachment.state !== "pending") host.attachment.begin("runtime", false);
  pendingRuntimeRewrites.delete(host);
  const integration = vscodeRIntegration(host);
  integration.resetForStart();
  host.clearPendingInputFlushTimer();
  host.clearPromptRenderTimer();
  host.lang.clearSessionState();
  host.clearPendingConsoleInput();
  host.pendingPromptToken = true;
  host.mode = "starting";
  host.promptReady = false;
  host.promptKind = "main";
  host.promptVisible = false;
  host.replyPromptText = "";
  host.pendingInitialPromptGap = true;
  host.submissionPending = false;
  host.awaitingExecutionStart = false;
  host.lastWriteEndedWithNewline = true;
  host.hasReceivedOutput = false;
  host.inputState.reset();
  host.cancelPendingSubmissions();
  host.activeSubmission = null;
  host.backendChildPid = undefined;
  host.sessionHostConnected = false;

  if (!host.runtimeBackend) {
    const expectedPath = host.extensionPath ? getBundledRustSidecarPath(host.extensionPath) : "";
    const details = expectedPath ? `\r\nExpected bundled sidecar:\r\n- ${expectedPath}` : "";
    host.writeEmitter.fire(
      `${ANSI.red}Failed to start R: sidecar backend not found.${ANSI.reset}${details}\r\n`
    );
    host.mode = "closed";
    return;
  }

  try {
    const args = [host.options.rPath, ...host.options.rArgs];
    const runtimeEnv: NodeJS.ProcessEnv = { ...host.options.env };
    await integration.prepareStart(runtimeEnv);
    if (host.attachment?.state === "cancelled" || host.attachment?.closing) return;
    if (host.extensionPath) {
      runtimeEnv.VSC_R_EXT = host.extensionPath;
      runtimeEnv.VSC_R_COLS = String(Math.max(20, host.dimensions.columns || 80));
      runtimeEnv.VSC_R_ROWS = String(Math.max(5, host.dimensions.rows || 24));
      const consoleProfilePath = path.join(host.extensionPath, "resources", "r", "console-profile.R");
      if (!fs.existsSync(consoleProfilePath)) {
        throw new Error(`Console bootstrap script not found at ${consoleProfilePath}`);
      }
      runtimeEnv.R_PROFILE_USER = consoleProfilePath;
    }
    if (host.options.cwd) {
      runtimeEnv.VSC_R_SESSION_CWD = host.options.cwd;
    }

    host.rProcess = host.runtimeBackend.start(args, {
      cwd: host.options.cwd,
      env: runtimeEnv,
      externalMathLibraryFolder: host.options.externalMathLibraryFolder,
      registerRuntime: host.registerRuntime,
    });
    integration.afterRuntimeStarted();
    primeRuntimeAttach(host);
    attachRuntimeSession(host, true, true);

    updateRuntimeTerminalName(host);
  } catch (err) {
    if (err instanceof SessionFailure) {
      err.reported = true;
      err = new Error(`${err.message} Automatic retries are paused. Start a new R Console or use Retry in Manage Persistent Sessions.`);
    }
    host.writeEmitter.fire(
      `${ANSI.red}Failed to start R: ${String(err)}${ANSI.reset}\r\n`
    );
    integration.handleRuntimeExit();
    host.attachment?.fail("runtime", err);
    host.rProcess = null;
    host.mode = "closed";
  }
}

export function requestRuntimeSessionAttachment(host: RuntimeHost): void {
  vscodeRIntegration(host).requestAttachment();
}

export function notifyRuntimeInputChanged(host: RuntimeHost): void {
  vscodeRIntegration(host).handleInputChanged();
}

export function primeRuntimeAttach(
  host: RuntimeHost
): void {
  host.sessionHostConnected = false;
  host.promptReady = false;
}

export function attachRuntimeSession(host: RuntimeHost, showStartupErrors: boolean = false, newRuntime = false): void {
  if (!host.runtimeBackend || !host.rProcess) {
    return;
  }
  vscodeRIntegration(host).attachRuntime();
  const backend = host.runtimeBackend;
  const session = host.rProcess;
  const isCurrent = (): boolean => host.runtimeBackend === backend && host.rProcess === session && host.mode !== "closed";
  backend.attach(session, {
    onStdout: (output) => {
      if (!isCurrent()) return;
      handleRuntimeOutput(host, output);
    },
    onStderr: (errorText) => {
      if (!isCurrent()) return;
      handleRuntimeError(host, errorText);
    },
    onControl: (event) => {
      if (!isCurrent()) return;
      handleRuntimeControl(host, event);
    },
    onExit: (code) => {
      if (!isCurrent()) return;
      handleRuntimeExit(host, code);
    },
    onError: (err) => {
      if (!isCurrent()) return;
      if (err instanceof SessionFailure) {
        err.reported = true;
        err = new Error(`${err.message} Automatic retries are paused. Start a new R Console or use Retry in Manage Persistent Sessions.`);
      }
      if (showStartupErrors) {
        host.writeEmitter.fire(
          `${ANSI.red}R runtime connection failed: ${err.message}${ANSI.reset}\r\n`
        );
      }
      const managed = host.attachment?.managed;
      host.attachment?.fail("runtime", err);
      backend.detach(session);
      if (newRuntime && !host.sessionHostConnected) backend.close(session);
      handleRuntimeExit(host, 1, "R runtime connection failed; this console is disconnected.");
      if (!managed && !host.attachment?.onFailure) void vscode.window.showErrorMessage(`R runtime connection failed: ${err.message}. Retry through Manage Persistent Sessions later.`);
    },
  });
}

export function handleRuntimeOutput(host: RuntimeHost, output: string): void {
  if (host.awaitingExecutionStart && host.activeSubmission) {
    host.awaitingExecutionStart = false;
  }
  host.hasReceivedOutput = true;
  host.clearPromptRenderTimer();
  host.clearReplyPromptRenderTimer();
  renderRuntimeOutput(host, output);
}

export function handleRuntimeControl(
  host: RuntimeHost,
  event: BackendControlEvent
): void {
  if (event.type !== "output-flush") {
    flushPendingRuntimeRewrite(host);
  }

  switch (event.type) {
    case "backend-ready":
      return;
    case "host-connected":
      host.sessionHostConnected = true;
      vscodeRIntegration(host).handleHostConnected();
      return;
    case "prompt":
      handleBackendPrompt(host, event.kind);
      if (event.kind === "main") {
        refreshPromptWorkspace(host);
        vscodeRIntegration(host).handleMainPrompt();
      }
      return;
    case "busy":
      if (event.value) {
        host.lang.updateRuntimeBusy(true);
        host.promptReady = false;
        if (host.awaitingExecutionStart && host.activeSubmission) {
          host.awaitingExecutionStart = false;
        }
        if (host.mode !== "reply" && (host.activeSubmission !== null || host.mode === "starting")) {
          host.mode = "executing";
        }
        return;
      }

      if (host.mode === "executing") {
        restoreReadyStateAfterExecution(host);
      }
      return;
    case "input-request":
      handleBackendInputRequest(host, event.prompt);
      return;
    case "input-end":
      if (host.mode === "reply") {
        host.clearReplyPromptRenderTimer();
        host.mode = host.activeSubmission ? "executing" : "ready";
        host.replyPromptText = "";
        host.inputState.reset();
      }
      return;
    case "dialog-request":
      void handleBackendDialogRequest(host, event.dialog);
      return;
    case "output-flush":
      if (host.mode === "reply" && !host.promptVisible) {
        host.scheduleReplyPrompt();
      } else if (
        !host.submissionPending &&
        host.mode === "ready" &&
        host.promptReady &&
        host.pendingPromptToken &&
        !host.promptVisible
      ) {
        host.schedulePrompt();
      }
      return;
    case "parse-status-result":
      return;
    case "host-error":
      if (event.message.trim().length > 0) {
        handleRuntimeError(
          host,
          event.message.endsWith("\n") ? event.message : `${event.message}\n`
        );
      }
      return;
    case "library-paths":
      host.lang.updateLibraryPaths(event.paths);
      return;
    case "session-state":
      applyRuntimeSessionState(host, event);
      return;
  }
}

function applyRuntimeSessionState(
  host: RuntimeHost,
  event: Extract<BackendControlEvent, { type: "session-state" }>
): void {
  if (typeof event.pid === "number" && Number.isFinite(event.pid) && event.pid > 0) {
    host.backendChildPid = event.pid;
    updateRuntimeTerminalName(host);
  }

  host.sessionHostConnected = true;
  if (host.attachment) host.attachment.runtimeReady = true;
  vscodeRIntegration(host).handleRuntimeState();
  host.lang.updateRuntimeBusy(event.busy || event.wait.kind !== "top-level" || event.wait.prompt !== "main");

  // R stays busy while a nested prompt such as readline() waits for input.
  if (event.wait.kind === "none" || (event.busy && event.wait.kind !== "nested")) {
    host.clearPromptRenderTimer();
    host.clearReplyPromptRenderTimer();
    if (host.promptVisible) {
      host.clearInputRender();
    }
    host.promptReady = false;
    host.promptVisible = false;
    host.pendingPromptToken = false;
    if (host.mode !== "closed") {
      host.mode = "executing";
    }
    return;
  }

  switch (event.wait.kind) {
    case "top-level":
      host.promptReady = true;
      host.promptKind = event.wait.prompt;
      host.replyPromptText = "";
      if (host.mode !== "closed") {
        host.mode = "ready";
      }
      if (!host.promptVisible) {
        host.pendingPromptToken = true;
      }
      if (event.wait.prompt === "main") {
        refreshPromptWorkspace(host);
        vscodeRIntegration(host).handleMainPrompt();
      }
      wakeRuntimeParser(host);
      host.startNextSubmission();
      return;
    case "nested":
      host.promptReady = false;
      host.replyPromptText = event.wait.prompt;
      if (host.mode !== "closed") {
        host.mode = "reply";
      }
      return;
  }
}

function restoreReadyStateAfterExecution(host: RuntimeHost): void {
  if (host.submissionPending) {
    return;
  }

  if (host.activeSubmission) {
    // Top-level submissions are complete when R returns the next prompt, not
    // when Windows emits an intermediate busy(false) transition during redraws.
    host.awaitingExecutionStart = false;
    return;
  }

  // busy(false) is not an input-ready event, including on a busy reconnect.
  if (!host.promptReady) return;

  host.mode = "ready";

  if (!host.promptReady || host.promptVisible) {
    return;
  }

  host.pendingPromptToken = true;
  host.schedulePrompt();
}

export function handleBackendPrompt(
  host: RuntimeHost,
  kind: "main" | "cont"
): void {
  if (host.awaitingExecutionStart && host.activeSubmission) {
    host.promptReady = true;
    host.promptKind = kind;
    host.replyPromptText = "";
    host.pendingPromptToken = false;
    return;
  }

  host.promptReady = true;
  host.promptKind = kind;
  host.replyPromptText = "";

  if (kind === "main") host.lang.updateRuntimeBusy(false);

  if (host.mode === "reply") {
    host.inputState.reset();
  }

  if (host.mode === "starting") {
    host.mode = "ready";
  } else if (host.activeSubmission) {
    if (kind === "main") {
      host.finishActiveSubmission();
    } else {
      host.activeSubmission = null;
      host.mode = "ready";
      void host.lang.refreshCompletionContextDocument(host.inputState.text);
    }
  } else {
    host.mode = "ready";
  }

  wakeRuntimeParser(host);

  if (host.submissionPending) {
    host.pendingPromptToken = false;
    if (kind === "main" && host.mode === "ready" && host.activeSubmission === null) {
      host.startNextSubmission();
    }
    return;
  }

  if (host.sendPendingConsoleInput("top-level")) {
    return;
  }

  host.pendingPromptToken = true;
  host.schedulePrompt();
  if (kind === "main" && host.mode === "ready" && host.activeSubmission === null) {
    host.startNextSubmission();
  }
}

export function handleBackendInputRequest(
  host: RuntimeHost,
  prompt: string
): void {
  const { prelude, inlinePrompt } = splitReplyPrompt(prompt);
  host.replyPromptText = inlinePrompt;
  host.clearPromptRenderTimer();
  host.clearReplyPromptRenderTimer();
  host.pendingPromptToken = false;
  host.promptReady = false;
  host.inputState.reset();

  if (host.promptVisible) {
    host.clearInputRender();
    host.promptVisible = false;
  }

  if (prelude.length > 0) {
    host.writeEmitter.fire(prelude);
    host.lastWriteEndedWithNewline = /(\n|\r)$/.test(prelude);
    host.renderer.renderedLineCount = 1;
    host.renderer.cursorRowFromTop = 0;
    host.recordOutputActivity();
  }

  host.mode = "reply";
  if (host.sendPendingConsoleInput("nested")) {
    return;
  }
  host.scheduleReplyPrompt();
}

function splitReplyPrompt(
  prompt: string
): { prelude: string; inlinePrompt: string } {
  const normalized = prompt.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const lastNewline = normalized.lastIndexOf("\n");
  if (lastNewline < 0) {
    return { prelude: "", inlinePrompt: normalized };
  }

  return {
    prelude: normalized.slice(0, lastNewline + 1).replace(/\n/g, "\r\n"),
    inlinePrompt: normalized.slice(lastNewline + 1),
  };
}

async function handleBackendDialogRequest(
  host: RuntimeHost,
  dialog: BackendDialogRequest
): Promise<void> {
  switch (dialog.kind) {
    case "choose-file":
      await handleChooseFileDialog(host, dialog.newFile);
      return;
    case "edit-expression":
      await handleEditExpressionDialog(host, dialog.path);
      return;
    case "edit-files":
      await handleEditFilesDialog(host, dialog.paths);
      return;
  }
}

async function handleChooseFileDialog(
  host: RuntimeHost,
  newFile: boolean
): Promise<void> {
  let selectedPath: string | undefined;
  const defaultUri =
    host.options.cwd && path.isAbsolute(host.options.cwd)
      ? vscode.Uri.file(host.options.cwd)
      : undefined;

  try {
    if (newFile) {
      const uri = await vscode.window.showSaveDialog({ defaultUri });
      selectedPath = uri?.fsPath;
    } else {
      const uris = await vscode.window.showOpenDialog({
        canSelectFiles: true,
        canSelectFolders: false,
        canSelectMany: false,
        defaultUri,
      });
      selectedPath = uris?.[0]?.fsPath;
    }
  } catch (error) {
    void vscode.window.showErrorMessage(`R Console file chooser failed: ${String(error)}`);
  }

  host.runtimeBackend?.sendSessionCommand(host.rProcess, {
    type: "dialog-result",
    result: {
      kind: "choose-file",
      path: selectedPath,
    },
  });
}

async function handleEditExpressionDialog(
  host: RuntimeHost,
  filePath: string
): Promise<void> {
  const completed = await runEditorSession(host, [filePath], true);

  host.runtimeBackend?.sendSessionCommand(host.rProcess, {
    type: "dialog-result",
    result: {
      kind: "edit-expression",
      completed,
    },
  });
}

async function handleEditFilesDialog(
  host: RuntimeHost,
  filePaths: string[]
): Promise<void> {
  const completed = await runEditorSession(host, filePaths, false);

  host.runtimeBackend?.sendSessionCommand(host.rProcess, {
    type: "dialog-result",
    result: {
      kind: "edit-files",
      completed,
    },
  });
}

async function runEditorSession(
  host: RuntimeHost,
  filePaths: readonly string[],
  normalizeTrailingNewline: boolean
): Promise<boolean> {
  try {
    const targetUris: vscode.Uri[] = [];
    const tabs: vscode.Tab[] = [];
    for (const filePath of filePaths) {
      const targetUri = await resolveEditorFileUri(host, filePath);
      targetUris.push(targetUri);
      const targetTab = await openEditorTab(targetUri);
      if (!tabs.includes(targetTab)) {
        tabs.push(targetTab);
      }
    }
    await waitForClosedTabs(tabs);
    if (normalizeTrailingNewline && targetUris.length > 0) {
      await ensureTrailingNewline(targetUris[0]);
    }
    return true;
  } catch (error) {
    void vscode.window.showErrorMessage(`R Console editor session failed: ${String(error)}`);
    return false;
  }
}

async function resolveEditorFileUri(
  host: RuntimeHost,
  filePath: string
): Promise<vscode.Uri> {
  const resolvedPath =
    path.isAbsolute(filePath)
      ? filePath
      : path.resolve(host.options.cwd ?? process.cwd(), filePath);
  if (!fs.existsSync(resolvedPath)) {
    await fs.promises.mkdir(path.dirname(resolvedPath), { recursive: true });
    await fs.promises.writeFile(resolvedPath, "");
  }
  const canonicalPath = await fs.promises.realpath(resolvedPath).catch(() => resolvedPath);
  return vscode.Uri.file(canonicalPath);
}

async function openEditorTab(targetUri: vscode.Uri): Promise<vscode.Tab> {
  const existingTabs = getTextTabs(targetUri);
  const document = await vscode.workspace.openTextDocument(targetUri);
  await vscode.window.showTextDocument(document, { preview: false });

  const activeTab = getActiveTextTab(targetUri);
  if (activeTab) {
    return activeTab;
  }

  const openedTab = getTextTabs(targetUri).find((tab) => !existingTabs.includes(tab));
  if (openedTab) {
    return openedTab;
  }

  throw new Error(`failed to track editor tab for ${targetUri.fsPath}`);
}

function waitForClosedTabs(tabs: readonly vscode.Tab[]): Promise<void> {
  if (tabs.length === 0 || tabs.every((tab) => !isTabOpen(tab))) {
    return Promise.resolve();
  }

  return new Promise((resolve) => {
    const remaining = new Set(tabs);
    const finishIfDone = (): void => {
      for (const tab of [...remaining]) {
        if (!isTabOpen(tab)) {
          remaining.delete(tab);
        }
      }
      if (remaining.size === 0) {
        subscription.dispose();
        resolve();
      }
    };

    const subscription = vscode.window.tabGroups.onDidChangeTabs((event) => {
      for (const tab of event.closed) {
        remaining.delete(tab);
      }
      finishIfDone();
    });

    finishIfDone();
  });
}

function getTextTabs(targetUri: vscode.Uri): vscode.Tab[] {
  const targetKey = targetUri.toString();
  const matches: vscode.Tab[] = [];
  for (const group of vscode.window.tabGroups.all) {
    for (const tab of group.tabs) {
      if (tab.input instanceof vscode.TabInputText && tab.input.uri.toString() === targetKey) {
        matches.push(tab);
      }
    }
  }
  return matches;
}

function getActiveTextTab(targetUri: vscode.Uri): vscode.Tab | undefined {
  const activeTab = vscode.window.tabGroups.activeTabGroup.activeTab;
  if (
    activeTab?.input instanceof vscode.TabInputText &&
    activeTab.input.uri.toString() === targetUri.toString()
  ) {
    return activeTab;
  }
  return undefined;
}

function isTabOpen(targetTab: vscode.Tab): boolean {
  return vscode.window.tabGroups.all.some((group) => group.tabs.includes(targetTab));
}

async function ensureTrailingNewline(targetUri: vscode.Uri): Promise<void> {
  let content: Buffer;
  try {
    content = await fs.promises.readFile(targetUri.fsPath);
  } catch {
    return;
  }

  if (content.length === 0) {
    return;
  }

  const lastByte = content[content.length - 1];
  if (lastByte === 0x0a || lastByte === 0x0d) {
    return;
  }

  const newline = content.toString("utf8").includes("\r\n") ? "\r\n" : "\n";
  await fs.promises.appendFile(targetUri.fsPath, newline);
}

function renderRuntimeOutput(host: RuntimeHost, text: string): void {
  if (!text) {
    return;
  }

  const formatted = vscodeRIntegration(host).filterRuntimeOutput(
    formatViewOutput(text)
  );
  if (!formatted) {
    return;
  }
  renderRuntimeText(host, formatted, didOutputEndWithLineFeed(formatted));
}

function handleRuntimeError(host: RuntimeHost, error: string): void {
  host.hasReceivedOutput = true;
  host.clearPromptRenderTimer();
  host.clearReplyPromptRenderTimer();
  const formatted = formatViewOutput(stripBracketedPasteMarkers(error));
  renderRuntimeText(
    host,
    colorRuntimeText(formatted, ANSI.red, ANSI.reset),
    didOutputEndWithLineFeed(formatted)
  );
}

function renderRuntimeText(
  host: RuntimeHost,
  text: string,
  endedWithLineFeed: boolean
): void {
  if (!text) {
    return;
  }

  const pending = getPendingRuntimeRewrite(host);
  if (pending.clearFrame) {
    if (shouldReplacePendingClearFrame(text)) {
      pending.clearFrame = null;
    } else {
      const pendingClearFrame = pending.clearFrame;
      pending.clearFrame = null;
      writeRuntimeText(
        host,
        pendingClearFrame.text,
        pendingClearFrame.endedWithLineFeed
      );
    }
  }

  if (pending.bareCarriageReturn) {
    pending.bareCarriageReturn = false;
    if (text === "\r") {
      pending.bareCarriageReturn = true;
      return;
    }
    if (shouldPrefixPendingCarriageReturn(text)) {
      text = `\r${text}`;
      endedWithLineFeed = didOutputEndWithLineFeed(text);
    } else if (!text.startsWith("\r")) {
      writeRuntimeText(host, "\r", false);
    }
  }

  if (text === "\r") {
    pending.bareCarriageReturn = true;
    return;
  }

  if (shouldDeferClearFrame(text)) {
    pending.clearFrame = {
      text,
      endedWithLineFeed,
    };
    return;
  }

  writeRuntimeText(host, text, endedWithLineFeed);
}

function writeRuntimeText(
  host: RuntimeHost,
  text: string,
  endedWithLineFeed: boolean
): void {
  const shouldRestoreReplyPrompt = host.mode === "reply";
  const shouldRestoreReadyPrompt =
    endedWithLineFeed &&
    !host.submissionPending &&
    host.mode === "ready" &&
    host.promptReady &&
    host.activeSubmission === null &&
    (host.pendingPromptToken || host.promptVisible || host.inputState.text.length > 0);
  const shouldRearmReadyPrompt =
    !host.submissionPending &&
    host.mode === "ready" &&
    host.promptReady &&
    host.activeSubmission === null &&
    (host.promptVisible || host.inputState.text.length > 0);
  host.recordOutputActivity();
  if (host.promptVisible || host.inputState.text.length > 0) {
    host.clearInputRender();
    host.promptVisible = false;
    if (shouldRearmReadyPrompt) {
      host.pendingPromptToken = true;
    }
  }

  if (isSimpleCarriageReturnRewrite(text)) {
    host.writeEmitter.fire(rewriteSimpleCarriageReturnOutput(text));
  } else {
    host.writeEmitter.fire(text);
  }

  host.lastWriteEndedWithNewline = endedWithLineFeed;
  host.renderer.renderedLineCount = 1;
  host.renderer.cursorRowFromTop = 0;

  if (shouldRestoreReplyPrompt) {
    host.scheduleReplyPrompt();
  } else if (shouldRestoreReadyPrompt) {
    host.pendingPromptToken = true;
    host.schedulePrompt();
  }
}

function shouldPrefixPendingCarriageReturn(text: string): boolean {
  return !text.startsWith("\r") && !text.includes("\n");
}

function shouldDeferClearFrame(text: string): boolean {
  return /^\r\s*\| +$/.test(stripSgrCodes(text));
}

function shouldReplacePendingClearFrame(text: string): boolean {
  return text.startsWith("\r") && !text.includes("\n");
}

function isSimpleCarriageReturnRewrite(text: string): boolean {
  const withoutSgr = stripSgrCodes(text);
  return (
    withoutSgr.startsWith("\r") &&
    !withoutSgr.includes("\n") &&
    !withoutSgr.includes("\b") &&
    !/\x1b/.test(withoutSgr)
  );
}

function rewriteSimpleCarriageReturnOutput(text: string): string {
  return `\x1b[2K\x1b[1G${text.slice(1)}`;
}

function colorRuntimeText(text: string, prefix: string, suffix: string): string {
  if (!text || text === "\r") {
    return text;
  }

  if (text.startsWith("\r") && !text.startsWith("\r\n")) {
    return `\r${prefix}${text.slice(1)}${suffix}`;
  }

  return `${prefix}${text}${suffix}`;
}

function stripSgrCodes(text: string): string {
  return text.replace(/\x1b\[[0-9;]*m/g, "");
}

function didOutputEndWithLineFeed(text: string): boolean {
  return text.endsWith("\r\n");
}

function getPendingRuntimeRewrite(host: RuntimeHost): PendingRuntimeRewrite {
  let pending = pendingRuntimeRewrites.get(host);
  if (!pending) {
    pending = {
      bareCarriageReturn: false,
      clearFrame: null,
    };
    pendingRuntimeRewrites.set(host, pending);
  }
  return pending;
}

function flushPendingRuntimeRewrite(host: RuntimeHost): void {
  const pending = pendingRuntimeRewrites.get(host);
  if (!pending) {
    return;
  }

  if (pending.clearFrame) {
    const clearFrame = pending.clearFrame;
    pending.clearFrame = null;
    writeRuntimeText(host, clearFrame.text, clearFrame.endedWithLineFeed);
  }

  if (pending.bareCarriageReturn) {
    pending.bareCarriageReturn = false;
    writeRuntimeText(host, "\r", false);
  }
}

export function sendRuntimeReply(host: RuntimeHost, text: string): void {
  host.clearReplyPromptRenderTimer();
  const sent =
    host.runtimeBackend?.sendSessionCommand(host.rProcess, {
      type: "reply-input",
      text,
    }) ?? false;

  if (!sent) {
    host.scheduleReplyPrompt();
    return;
  }

  if (host.promptVisible) {
    host.captureVisibleInputForReplay();
    host.writeEmitter.fire("\r\n");
    host.lastWriteEndedWithNewline = true;
    host.renderer.renderedLineCount = 1;
    host.renderer.cursorRowFromTop = 0;
    host.promptVisible = false;
  }
  host.inputState.reset();
  host.mode = host.activeSubmission ? "executing" : "ready";
  host.awaitingExecutionStart = false;
  host.replyPromptText = "";
}

function startRuntimeSubmission(host: RuntimeHost, task: Submission): void {
  const bytes = Buffer.byteLength(task.code, "utf8");
  const sizeError = bytes > MAX_BACKEND_FRAME_BYTES ? new BackendFrameSizeError(bytes) : undefined;
  // A rejected expression must cancel and restore unsent work just like a delivery failure.
  const sent = !sizeError && (host.runtimeBackend?.sendSessionCommand(host.rProcess, {
    type: "submit",
    code: task.code,
  }) ?? false);
  if (!sent) {
    const restored = restoreSubmissionSource([task, ...host.submissionQueue], host.inputState.text,
      host.inputState.cursorPosition);
    host.cancelPendingSubmissions();
    host.activeSubmission = null;
    host.submissionPending = false;
    host.awaitingExecutionStart = false;
    host.mode = "ready";
    host.inputState.text = restored.code;
    host.inputState.cursorPosition = restored.cursor;
    if (host.promptVisible) {
      host.clearInputRender();
      host.promptVisible = false;
    }
    host.pendingPromptToken = true;
    handleRuntimeError(host, `${sizeError?.message ?? "R submission was not sent."} Unsent code restored for editing.\n`);
    host.schedulePrompt();
    return;
  }
  host.submissionPending = false;
  host.pendingPromptToken = false;
  host.awaitingExecutionStart = true;
  host.mode = "executing";
  writeRuntimeSubmissionEcho(host, task);
  host.promptReady = false;
  host.clearPromptRenderTimer();
}

export function finishRuntimeSubmission(host: RuntimeHost): void {
  host.activeSubmission = null;
  host.awaitingExecutionStart = false;
  host.mode = "ready";
  void host.lang.refreshCompletionContextDocument(host.inputState.text);
}

export function startNextRuntimeSubmission(host: RuntimeHost): void {
  if (!runtimeIsReady(host)) return;
  const next = host.submissionQueue[0];
  if (!next || next.kind === "parse") return;
  host.submissionQueue.shift();
  if (next.kind === "edit") {
    const draft = host.inputState.text;
    const cursor = host.inputState.cursorPosition;
    const prefix = next.editCursor === undefined
      ? next.code + (draft && !/\n[ \t]*$/.test(next.code) ? "\n" : "")
      : next.code.slice(0, next.editCursor);
    const suffix = next.editCursor === undefined ? "" : next.code.slice(next.editCursor);
    host.inputState.text = prefix + draft + suffix;
    host.inputState.cursorPosition = prefix.length + cursor;
    host.mode = "ready";
    host.renderInput();
    return;
  }
  host.activeSubmission = next;
  startRuntimeSubmission(host, next);
}

/** Reserve the accepted batch before asynchronous parsing begins. */
export function reserveRuntimeSubmission(
  host: RuntimeHost,
  code: string,
  continuationEdit?: Submission["continuationEdit"]
): Submission {
  const slot: Submission = { kind: "parse", code, initialPromptKind: host.promptKind, continuationEdit };
  const tail = host.submissionQueue.at(-1);
  if (tail?.kind === "edit") {
    // Parsing may have finished while an earlier expression is still running.
    // The queued tail still belongs to the next accepted input.
    host.submissionQueue.pop();
    continueSubmission(slot, tail.code, tail.initialPromptKind, tail.editCursor);
  }
  const previous = latestParsing.get(host);
  let previousDone: Promise<void> | undefined;
  if (previous && previous.generation === host.submissionGeneration) {
    // Allocate a completion promise only when another reservation needs to wait.
    previous.done ??= new Promise<void>((resolve) => { previous.finish = resolve; });
    previousDone = previous.done;
  }
  slot.parsing = {
    generation: host.submissionGeneration,
    previous: previousDone,
  };
  latestParsing.set(host, slot.parsing);
  host.submissionQueue.push(slot);
  return slot;
}

function continueSubmission(
  slot: Submission,
  code: string,
  promptKind: Submission["initialPromptKind"],
  cursor?: number
): void {
  // Input accepted while Enter is being checked belongs at the saved editing
  // position, just as typing after restoration would. Editor tails without an
  // Enter edit continue on the next line.
  const prefix = cursor === undefined
    ? code + (/\n[ \t]*$/.test(code) ? "" : "\n")
    : code.slice(0, cursor);
  const suffix = cursor === undefined ? "" : code.slice(cursor);
  if (cursor !== undefined) slot.editCursor = prefix.length + slot.code.length;
  else if (slot.editCursor !== undefined) slot.editCursor += prefix.length;
  slot.code = prefix + slot.code + suffix;
  if (slot.continuationEdit) slot.continuationEdit.cursor += prefix.length;
  slot.initialPromptKind = promptKind;
}

function restoreSubmissionSource(submissions: Submission[], draft: string, draftCursor: number): { code: string; cursor: number } {
  let restored: Submission | undefined;
  for (const submission of submissions) {
    const code = submission.code || submission.continuationEdit?.text || "";
    if (!code) continue;
    const editCursor = submission.editCursor === undefined ? undefined
      : Math.max(0, Math.min(code.length, submission.editCursor - (submission.parsing?.sourceOffset ?? 0)));
    const next = { ...submission, code: code.replace(/\r\n?/g, "\n"), editCursor, continuationEdit: undefined };
    if (restored) continueSubmission(next, restored.code, restored.initialPromptKind, restored.editCursor);
    restored = next;
  }
  if (!restored) return { code: draft, cursor: draftCursor };
  const cursor = restored.editCursor ?? restored.code.length;
  const prefix = restored.code.slice(0, cursor);
  const suffix = restored.code.slice(cursor);
  const separator = draft && restored.editCursor === undefined && !/\n[ \t]*$/.test(prefix) ? "\n" : "";
  return { code: prefix + separator + draft + suffix, cursor: cursor + separator.length + draftCursor };
}

export async function enqueueRuntimeSubmission(
  host: RuntimeHost,
  code: string,
  skipSplit: boolean = false,
  slot: Submission = reserveRuntimeSubmission(host, code),
  onAcceptedBlock?: (block: string) => void
): Promise<string[]> {
  const generation = host.submissionGeneration;
  const blocks: string[] = [];
  const publish = (block: string, kind: Submission["kind"], editCursor?: number): void => {
    const index = host.submissionQueue.indexOf(slot);
    if (index < 0 || generation !== host.submissionGeneration) return;
    host.submissionQueue.splice(index, 0, {
      kind, code: block, initialPromptKind: slot.initialPromptKind, editCursor,
    });
    if (kind === "execute") blocks.push(block);
    startNextRuntimeSubmission(host);
    // Record each accepted expression now; cancelling later parsing must not
    // erase earlier history. An immediate delivery failure invalidates this
    // generation and leaves the unsent expression available for retry instead.
    if (kind === "execute" && generation === host.submissionGeneration) onAcceptedBlock?.(block);
  };

  try {
    if (slot.parsing?.previous) {
      await slot.parsing.previous;
      slot.parsing.previous = undefined;
    }
    if (generation !== host.submissionGeneration || !host.submissionQueue.includes(slot)) return blocks;
    // Parser ownership follows the submission, never the last console to connect.
    const nativeParse = host.sessionHostConnected && host.runtimeBackend?.hasCapability(host.rProcess, "parse-status")
      ? (source: string) => requestRuntimeParseStatus(host, source)
      : undefined;
    const hasContinuation = code !== slot.code;
    code = slot.code;
    if (skipSplit && !hasContinuation) {
      slot.code = "";
      const block = normalizeSubmissionBlock(code);
      if (block.trim()) publish(block, "execute");
    } else {
      const normalized = code.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
      const lines = normalized.split("\n");
      let pending = "";
      let pendingStart = 0;
      let offset = 0;
      for (const line of lines) {
        if (!pending) pendingStart = offset;
        offset += line.length + 1;
        pending = pending ? pending + "\n" + line : line;
        const block = normalizeSubmissionBlock(pending);
        if (!block.trim()) continue;
        const complete = await host.inputState.isExpressionCompleteAsync(block, nativeParse);
        if (generation !== host.submissionGeneration || !host.submissionQueue.includes(slot)) return blocks;
        if (complete) {
          // On delivery failure, the placeholder contains only the not-yet-published tail.
          slot.code = normalized.slice(offset);
          if (slot.parsing) slot.parsing.sourceOffset = offset;
          if (!slot.code) slot.continuationEdit = undefined;
          publish(block, "execute");
          pending = "";
        }
      }
      if (normalizeSubmissionBlock(pending).trim()) {
        let editCursor = slot.editCursor === undefined ? undefined
          : Math.max(0, Math.min(pending.length, slot.editCursor - pendingStart));
        if (slot.continuationEdit) {
          const { cursor, text } = slot.continuationEdit;
          const position = Math.max(0, Math.min(pending.length, cursor - pendingStart));
          pending = pending.slice(0, position) + text + pending.slice(position);
          editCursor = position + text.length;
        }
        slot.code = "";
        const next = host.submissionQueue[host.submissionQueue.indexOf(slot) + 1];
        if (next?.kind === "parse") {
          // Transfer ownership before releasing the next parser. Never restore
          // this prefix into the editor as well as passing it to queued input.
          continueSubmission(next, pending, slot.initialPromptKind, editCursor);
        } else {
          // With no accepted successor, the editable buffer owns continuation.
          // Subsequent Enter snapshots already include that buffer.
          publish(pending, "edit", editCursor);
        }
      }
    }
  } finally {
    const index = host.submissionQueue.indexOf(slot);
    if (index >= 0) {
      host.submissionQueue.splice(index, 1);
      startNextRuntimeSubmission(host);
      // A comment-only batch produces no R prompt event. Restore the local
      // prompt once all accepted work is idle, without interrupting execution
      // or redrawing an already visible prompt.
      if (generation === host.submissionGeneration && host.mode === "ready" &&
        !host.activeSubmission && host.submissionQueue.length === 0 && !host.promptVisible) {
        host.pendingPromptToken = true;
        host.schedulePrompt();
      }
    }
    slot.parsing?.finish?.();
    if (latestParsing.get(host) === slot.parsing) latestParsing.delete(host);
    if (slot.parsing?.refreshWorkspace && generation === host.submissionGeneration) refreshPromptWorkspace(host);
    slot.parsing = undefined;
  }
  void host.lang.refreshCompletionContextDocument(host.inputState.text);
  return blocks;
}

function normalizeSubmissionBlock(code: string): string {
  return stripCommentLines(code.replace(/\n+$/, ""))
    .replace(/^(?:[ \t]*[\r\n])+/, "")
    .trimEnd();
}

function writeRuntimeSubmissionEcho(host: RuntimeHost, task: Submission): void {
  if ((host.mode !== "ready" && host.mode !== "executing") || !host.promptReady) {
    return;
  }

  host.historyBrowsing = false;
  host.historyCollapsed = true;

  configureMainPrompt(host.renderer);

  if (host.promptVisible || host.inputState.text.length > 0) {
    host.clearInputRender();
    host.promptVisible = false;
  } else {
    if (host.pendingInitialPromptGap) {
      if (host.hasReceivedOutput) {
        host.writeEmitter.fire("\r\n");
      }
      host.lastWriteEndedWithNewline = true;
      host.pendingInitialPromptGap = false;
    } else if (!host.lastWriteEndedWithNewline) {
      host.writeEmitter.fire("\r\n");
      host.lastWriteEndedWithNewline = true;
    }
  }

  host.pendingPromptToken = false;
  const plainLines = task.code.split("\n");
  host.syntax.setSource(plainLines);
  const plan = buildSubmissionRenderPlan(
    plainLines,
    Math.max(1, host.dimensions.rows - 1),
    host.dimensions.columns,
    host.renderer.promptLen,
    getContinuationPromptLength(host.renderer.continuationPromptText)
  );
  const styledLines = host.syntax.highlightLines(plan.lines, plan.sourceLineMap);
  const promptKinds = [...plan.promptKinds];
  if (task.initialPromptKind === "cont" && promptKinds.length > 0) {
    promptKinds[0] = "cont";
  }
  writeRuntimeSubmissionLines(host, styledLines, promptKinds);
  host.promptVisible = false;
}

function writeRuntimeSubmissionLines(
  host: RuntimeHost,
  styledLines: string[],
  promptKinds: Array<"main" | "cont">
): void {
  const continuationPad = 2;

  styledLines.forEach((line, index) => {
    if (index > 0) {
      host.writeEmitter.fire("\r\n");
    }
    const promptKind = promptKinds[index] ?? (index === 0 ? "main" : "cont");
    const prompt =
      promptKind === "main"
        ? `${ANSI.reset}${host.renderer.promptColor}${host.renderer.promptText}${ANSI.reset}`
        : (host.renderer.continuationPromptText === null
            ? " ".repeat(continuationPad)
            : `${ANSI.reset}${host.renderer.continuationPromptColor}${host.renderer.continuationPromptText}${ANSI.reset}`);
    host.writeEmitter.fire(prompt + line);
  });

  host.writeEmitter.fire("\r\n");
  host.lastWriteEndedWithNewline = true;
  host.renderer.renderedLineCount = 1;
  host.renderer.cursorRowFromTop = 0;
}
export function interruptRuntime(host: RuntimeHost): void {
  if (!host.rProcess || !host.runtimeBackend?.isAlive(host.rProcess)) {
    return;
  }

  const sendInterrupt = (): boolean =>
    host.runtimeBackend?.sendSessionCommand(host.rProcess, {
      type: "interrupt",
    }) ?? false;

  if (host.isSessionProtocolActive() && host.mode === "executing") {
    if (!sendInterrupt()) {
      return;
    }
    host.writeEmitter.fire("^C\r\n");
    host.inputState.reset();
    host.promptVisible = false;
    host.pendingPromptToken = false;
    host.clearPendingConsoleInput();
    host.cancelPendingSubmissions();
    return;
  }

  if (host.isSessionProtocolActive() && host.mode === "reply") {
    if (!sendInterrupt()) {
      host.scheduleReplyPrompt();
      return;
    }
    host.clearReplyPromptRenderTimer();
    host.writeEmitter.fire("^C\r\n");
    host.clearInputRender();
    host.inputState.reset();
    host.promptVisible = false;
    host.replyPromptText = "";
    host.mode = "executing";
    host.clearPendingConsoleInput();
    host.cancelPendingSubmissions();
    return;
  }

  if (host.mode === "ready" && host.inputState.text.length > 0) {
    host.clearInputRender();
    host.inputState.reset();
    host.renderInput();
    host.clearPendingConsoleInput();
    host.cancelPendingSubmissions();
    return;
  }

  if (!sendInterrupt()) {
    return;
  }

  host.writeEmitter.fire("^C\r\n");
  host.inputState.reset();
  host.promptVisible = false;
  host.clearPendingConsoleInput();
  host.cancelPendingSubmissions();
}

export function handleRuntimeExit(host: RuntimeHost, code: number, message = `R exited with code ${code}`): void {
  if (host.attachment?.state === "pending") host.attachment.cancel();
  vscodeRIntegration(host).handleRuntimeExit();
  host.clearPendingInputFlushTimer();
  host.clearPromptRenderTimer();
  host.clearReplyPromptRenderTimer();
  host.clearPendingConsoleInput();
  flushPendingRuntimeRewrite(host);

  host.lang.clearSessionState();
  host.rProcess = null;
  host.backendChildPid = undefined;
  host.sessionHostConnected = false;
  host.mode = "closed";
  host.promptReady = false;
  host.promptVisible = false;
  host.replyPromptText = "";
  host.awaitingExecutionStart = false;
  host.submissionPending = false;

  host.cancelPendingSubmissions();
  host.activeSubmission = null;

  host.writeEmitter.fire(
    `\r\n${ANSI.yellow}${message}${ANSI.reset}\r\n`
  );
  host.closeEmitter.fire(code);
}
