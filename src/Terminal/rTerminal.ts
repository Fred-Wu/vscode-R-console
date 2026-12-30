import type { PreparedSessionAttachment, WindowsRuntimeSelection } from "../Runtime/sessions/windowsRuntimeSelection";
import type { PipeMember } from "../Runtime/sessions/windowsHelper";
import { SessionAttachment, type AttachmentResult } from "../Runtime/sessions/sessionAttachment";
import * as vscode from "vscode";
import { Terminal as HeadlessTerminal, type IBufferCell, type IBufferLine } from "@xterm/headless";
import { CompletionPickItem, getCompletionContext, getStaticCompletionContext, parseRuntimeMemberQuery, type RuntimeFunctionSourceTarget } from "../Language/completion";
import { logConsoleCompletionDecision, noteConsoleCompletionContext } from "../Language/completion/diagnostics/outputChannel";
import { completionDecisionContext } from "../Language/completion/diagnostics/diagnostics";
import { getCallOpenings, isCallableName } from "../Language/syntax/parser";
import { InlineOverlay } from "./completion/inlineOverlay";
import { InlineCompletion, resolveInlineCompletionColors } from "./completion/inlineCompletion";
import {
  ANSI,
  stripBracketedPasteMarkers,
} from "./rendering/ansi";
import { ConsoleSyntax } from "./rendering/consoleSyntax";
import { HistoryManager, getHistoryPickerTogglePresentation,
  historyPickerText, type HistoryScope } from "./history";
import { InputState } from "./input/inputState";
import { KeyProcessor, KeyAction } from "./input/keyProcessor";
import { Renderer } from "./rendering/renderer";
import {
  getContinuationPromptLength,
  getRenderedRowCount,
  getWrappedLineLayout,
} from "./rendering/inputViewport";
import {
  type RTerminalOptions,
} from "./rTerminal/options";
import {
  RuntimeBackend,
  type RuntimeSessionHandle,
  type RuntimeSessionReconnectInfo,
  type RegisterRuntime,
} from "../Runtime/backend/runtimeBackend";
import type { MemberInspectionResult, MemberInspectionTarget } from "../Runtime/backend/backendProtocol";
import type { WorkspaceData } from "../Runtime/VSCR";
import {
  InputSnapshot,
  RTermLang,
} from "./rTerminal/lang";
import {
  buildInputRenderPlan,
  clearInputRender as clearViewInputRender,
  configureMainPrompt,
  getPromptRenderDelay as getViewPromptRenderDelay,
  getReplyPromptRenderDelay as getViewReplyPromptRenderDelay,
  type InputRenderPlan,
  renderInput as renderViewInput,
} from "./rTerminal/view";
import {
  createRuntimeBackend,
  requestRuntimeSessionAttachment,
  notifyRuntimeInputChanged,
  closeRuntimeVscodeRIntegration,
  enqueueRuntimeSubmission,
  reserveRuntimeSubmission,
  wakeRuntimeParser,
  finishRuntimeSubmission,
  getCachedRuntimeWorkspaceData,
  getRuntimeTerminalName,
  isDefaultRuntimeTerminalName,
  interruptRuntime,
  attachRuntimeSession,
  primeRuntimeAttach,
  updateRuntimeTerminalName,
  type RuntimeHost,
  startNextRuntimeSubmission,
  type Submission,
  type TerminalMode,
  sendRuntimeReply,
  startRuntime,
  setRuntimeVscodeRSessionActive,
  setRuntimeVscodeRTerminal,
  disposeRuntimeVscodeRIntegrationUi,
} from "./rTerminal/runtime";

export { resolveRTerminalOptions } from "./rTerminal/options";

class TrackingWriteEmitter extends vscode.EventEmitter<string> {
  constructor(private readonly onFireCallback: (data: string) => void) {
    super();
  }

  override fire(data: string): void {
    this.onFireCallback(data);
    super.fire(data);
  }
}

type ReplayTerminal = HeadlessTerminal & {
  _core: {
    unicodeService: { wcwidth(codePoint: number): number };
    _writeBuffer: {
      writeSync(data: string): void;
    };
  };
};

type SerializedReplayRow = {
  plainText: string;
  styledText: string;
  wrapped: boolean;
};

type SerializedCellStyle = {
  fgMode: "default" | "palette" | "rgb";
  fg: number;
  bgMode: "default" | "palette" | "rgb";
  bg: number;
  bold: boolean;
  italic: boolean;
  dim: boolean;
  underline: boolean;
  blink: boolean;
  inverse: boolean;
  invisible: boolean;
  strikethrough: boolean;
  overline: boolean;
};

type PersistedReplaySnapshot = {
  lines: string[];
  finalRow: number;
  cursorRow: number;
  cursorCol: number;
};

type PersistedUiSnapshot = {
  replay: PersistedReplaySnapshot;
  replayColumns: number;
  replayRows: number;
  mode: TerminalMode;
  promptReady: boolean;
  promptKind: "main" | "cont";
  promptVisible: boolean;
  replyPromptText: string;
  pendingPromptToken: boolean;
  pendingInitialPromptGap: boolean;
  lastWriteEndedWithNewline: boolean;
  hasReceivedOutput: boolean;
  backendChildPid?: number;
};

export type PersistedRTerminalOptions = Pick<
  RTerminalOptions,
  "rPath" | "rArgs" | "bracketedPaste" | "cwd"
>;

export type PersistedRTerminalState = {
  options: PersistedRTerminalOptions;
  runtime: RuntimeSessionReconnectInfo;
  ui: PersistedUiSnapshot;
};

export class RTerminal implements vscode.Pseudoterminal {
  private writeEmitter: vscode.EventEmitter<string>;
  private readonly inlineCompletion: InlineCompletion;
  private inlineMouseReporting = false;
  private inlineBoxTop: number | undefined;
  private inlinePressedChoice: CompletionPickItem | undefined;
  private inlineSuggestionRowCount = 0;
  private inlineOverlay?: InlineOverlay;
  private inlineCompletionTimer: ReturnType<typeof setTimeout> | undefined;
  private inlineCompletionExplicit = false;
  private readonly inlineThemeDisposables: vscode.Disposable[] = [];
  private closeEmitter = new vscode.EventEmitter<number>();
  private nameEmitter = new vscode.EventEmitter<string>();
  private pidEmitter = new vscode.EventEmitter<number | undefined>();
  private lastKnownPid: number | undefined;
  private customTerminalName: string | undefined;

  get onDidWrite(): vscode.Event<string> {
    return this.writeEmitter.event;
  }
  get onDidClose(): vscode.Event<number> {
    return this.closeEmitter.event;
  }
  get onDidChangeName(): vscode.Event<string> {
    return this.nameEmitter.event;
  }
  get onDidChangePid(): vscode.Event<number | undefined> {
    return this.pidEmitter.event;
  }

  private rProcess: RuntimeSessionHandle | null = null;
  private backendChildPid: number | undefined;
  private dimensions: { columns: number; rows: number } = { columns: 80, rows: 24 };

  private syntax: ConsoleSyntax;
  private renderer: Renderer;
  private inputState = new InputState(() => this.onInputChanged());
  private inputChangeScheduled = false;
  private readonly restoringPersistentSession: boolean;
  private keyProcessor = new KeyProcessor();

  private rHistory: HistoryManager;
  private historyBrowsing = false;
  private historyCollapsed = true;
  private savedHistoryInput: { text: string; cursor: number } | undefined;
  private historyNavigationLoading = false;
  private historyNavigationQueue: number[] = [];
  private escPendingClear = false;

  private lang: RTermLang;

  private runtimeBackend: RuntimeBackend | undefined;
  private sessionHostConnected = false;

  private promptReady = false;
  promptKind: "main" | "cont" = "main";
  private promptVisible = false;
  private replyPromptText = "";
  private pendingPromptToken = false;
  private lastWriteEndedWithNewline = true;
  private hasReceivedOutput = false;
  private replayStartAbsoluteRow = 0;
  private terminalState: ReplayTerminal;
  private suppressTerminalStateCapture = false;
  private static readonly TERMINAL_SCROLLBACK = 5000;
  private pendingInitialPromptGap = false;
  private promptRenderTimer: NodeJS.Timeout | null = null;
  private replyPromptRenderTimer: NodeJS.Timeout | null = null;
  private lastOutputAt = 0;

  private mode: TerminalMode = "starting";
  private submissionPending = false;
  private awaitingExecutionStart = false;
  private pendingInputFlushTimer: NodeJS.Timeout | null = null;
  private pendingProgrammaticInput = "";
  private pendingConsoleInputLines: string[] = [];
  private runtimeHostAdapter!: RuntimeHost;

  private programmaticSubmissionQueue: Promise<void> = Promise.resolve();
  private submissionGeneration = 0;

  private submissionQueue: Submission[] = [];
  private activeSubmission: Submission | null = null;
  private extensionResourcesDisposePromise: Promise<void> | undefined;

  private inBracketPaste = false;
  private pasteBuffer = "";

  private autoMatch = true;
  private tabSize = 2;
  private pipeOperator: "|>" | "%>%" = "|>";
  private lastSearchTerm = "";
  private reverseSearchQueue: Promise<void> = Promise.resolve();

  constructor(
    private options: RTerminalOptions,
    private extensionPath: string = "",
    restoreState?: PersistedRTerminalState,
    terminalName?: string,
    private readonly historyStorage?: { folder: string; state: vscode.Memento },
    readonly attachment = new SessionAttachment(),
    private readonly registerRuntime?: RegisterRuntime,
    preparedConnection?: PreparedSessionAttachment
  ) {
    this.restoringPersistentSession = Boolean(restoreState?.runtime);
    if (terminalName && !isDefaultRuntimeTerminalName(terminalName)) {
      this.customTerminalName = terminalName;
    }
    if (
      typeof restoreState?.ui.replayColumns === "number" &&
      Number.isFinite(restoreState.ui.replayColumns) &&
      restoreState.ui.replayColumns > 0 &&
      typeof restoreState.ui.replayRows === "number" &&
      Number.isFinite(restoreState.ui.replayRows) &&
      restoreState.ui.replayRows > 0
    ) {
      this.dimensions = {
        columns: Math.max(20, restoreState.ui.replayColumns),
        rows: Math.max(5, restoreState.ui.replayRows),
      };
    }
    this.terminalState = this.createReplayTerminal();
    this.inlineCompletion = new InlineCompletion(this.terminalState._core.unicodeService);
    this.writeEmitter = this.createWriteEmitter();
    this.runtimeBackend = createRuntimeBackend(this.extensionPath);
    if (!historyStorage) {
      throw new Error("R Console history storage is unavailable.");
    }
    const configuredScope = vscode.workspace.getConfiguration("r.console")
      .get<string>("historyScope", "workspace");
    const historyScope: HistoryScope = configuredScope === "global" ? "global" : "workspace";
    this.rHistory = new HistoryManager({
      storageFolder: historyStorage.folder,
      scope: historyScope,
      workspaceFolder: this.options.cwd,
    });
    this.rHistory.load();
    this.rHistory.setSearchNoDuplicates(true);
    this.lang = new RTermLang({
      extensionPath: this.extensionPath,
      rPath: this.options.rPath,
      env: this.options.env,
      cwd: this.options.cwd,
      getRecentSessionEntries: () => this.rHistory.getRecentSessionEntries(),
      onPackagesChanged: () => this.dismissInlineCompletion(this.promptVisible),
      requestRuntimeMemberCompletions: (expression, operator) =>
        this.requestStoredMemberCompletions(expression, operator),
      requestRuntimeFunctionSource: (name, target) => this.requestStoredFunctionSource(name, target),
      requestRuntimeFunctionArguments: expression => this.requestStoredFunctionArguments(expression),
      getStaticAnalysisEnabled: () =>
        vscode.workspace.getConfiguration("r.console").get<boolean>("completion.staticAnalysis", false),
    });

    this.syntax = new ConsoleSyntax(
      () => {
        if (this.promptVisible) {
          this.renderInput();
        }
      }
    );
    this.renderer = new Renderer((text) => this.writeEmitter.fire(text), this.syntax,
      text => [...text].reduce((width, character) =>
        width + this.terminalState._core.unicodeService.wcwidth(character.codePointAt(0)!), 0));

    this.loadSettings();
    this.inlineThemeDisposables.push(
      vscode.window.onDidChangeActiveColorTheme(() => {
        if (this.inlineCompletion.visible) this.renderInput();
      }),
      vscode.workspace.onDidChangeConfiguration(event => {
        if (event.affectsConfiguration("workbench.colorCustomizations") &&
            this.inlineCompletion.visible) this.renderInput();
      })
    );
    this.runtimeHostAdapter = this.createRuntimeHost();

    if (restoreState?.runtime && this.runtimeBackend) {
      this.applyPersistedUiSnapshot(restoreState.ui);
      this.rProcess = this.runtimeBackend.reconnect(restoreState.runtime, preparedConnection);
      primeRuntimeAttach(this.runtimeHost());
      attachRuntimeSession(this.runtimeHost(), true);
      updateRuntimeTerminalName(this.runtimeHost());
    }
  }

  /** Never start native completion after input has been accepted for parsing.
   * The reservation remains active across the parse-result/submit-frame gap. */
  private requestStoredMemberCompletions(
    expression: string, operator: MemberInspectionTarget
  ): Promise<MemberInspectionResult | undefined> | undefined {
    if (this.mode !== "ready" || !this.promptReady || this.submissionQueue.length > 0 ||
        this.activeSubmission !== null || this.submissionPending || this.awaitingExecutionStart) {
      return undefined;
    }
    const query = parseRuntimeMemberQuery(expression, operator);
    if (!query) {
      if (!vscode.workspace.getConfiguration("r.console").get<boolean>("completion.staticAnalysis", false)) {
        logConsoleCompletionDecision({ kind: "Rejected", reason: "executable-receiver" },
          expression + operator, this.lang.completionDiagnosticsScope);
      }
      return undefined;
    }
    const reportUnavailable = () => {
      // Top-level metadata may have a cached fallback; report failures
      // to inspect nested paths, where an empty list would be ambiguous.
      if (query.steps.length) {
        logConsoleCompletionDecision({ kind: "Unavailable", reason: "runtime-unavailable" },
          expression + operator, this.lang.completionDiagnosticsScope);
      }
    };
    const response = this.runtimeBackend?.inspectMemberNames?.(this.rProcess, query);
    if (!response) {
      reportUnavailable();
      return undefined;
    }
    return response.then(result => {
      if (result.status === "suppressed") {
        if (!vscode.workspace.getConfiguration("r.console").get<boolean>("completion.staticAnalysis", false)) {
          logConsoleCompletionDecision({ kind: "Suppressed", reason: result.reason },
            expression + operator, this.lang.completionDiagnosticsScope);
        }
      } else if (result.status === "unavailable") {
        reportUnavailable();
      }
      return result;
    }, () => {
      reportUnavailable();
      return { status: "unavailable" as const };
    });
  }

  // Retrieve stored closure syntax or check a receiver's root binding identity.
  // The backend uses the same idle/submission gate and native C error guard as
  // member inspection. Unsupported or unsafe bindings have no source result.
  private requestStoredFunctionSource(name: string, target: RuntimeFunctionSourceTarget = "source"): Promise<MemberInspectionResult | undefined> | undefined {
    if (this.mode !== "ready" || !this.promptReady || this.submissionQueue.length > 0 ||
        this.activeSubmission !== null || this.submissionPending || this.awaitingExecutionStart) {
      return undefined;
    }
    const response = this.runtimeBackend?.inspectMemberNames?.(this.rProcess,
      { root: name, steps: [], target });
    return response;
  }

  private requestStoredFunctionArguments(expression: string): Promise<MemberInspectionResult | undefined> | undefined {
    if (this.mode !== "ready" || !this.promptReady || this.submissionQueue.length > 0 ||
        this.activeSubmission !== null || this.submissionPending || this.awaitingExecutionStart) return undefined;
    const query = parseRuntimeMemberQuery(expression, "arguments");
    if (!query) return undefined;
    return this.runtimeBackend?.inspectMemberNames?.(this.rProcess, query);
  }

  private createWriteEmitter(): vscode.EventEmitter<string> {
    return new TrackingWriteEmitter((data) => this.captureTerminalWrite(data));
  }

  private createReplayTerminal(): ReplayTerminal {
    return new HeadlessTerminal({
      cols: Math.max(20, this.dimensions.columns || 80),
      rows: Math.max(5, this.dimensions.rows || 24),
      scrollback: RTerminal.TERMINAL_SCROLLBACK,
      allowProposedApi: true,
    }) as ReplayTerminal;
  }

  private captureTerminalWrite(data: string): void {
    if (this.suppressTerminalStateCapture || data.length === 0) {
      return;
    }
    this.terminalState._core._writeBuffer.writeSync(data);
  }

  private withTerminalStateCaptureSuppressed<T>(action: () => T): T {
    const previous = this.suppressTerminalStateCapture;
    this.suppressTerminalStateCapture = true;
    try {
      return action();
    } finally {
      this.suppressTerminalStateCapture = previous;
    }
  }

  private syncReplayTerminalSize(): void {
    this.terminalState.resize(
      Math.max(20, this.dimensions.columns || 80),
      Math.max(5, this.dimensions.rows || 24)
    );
  }

  private applyPersistedUiSnapshot(snapshot: PersistedUiSnapshot): void {
    this.mode = "starting";
    this.promptReady = false;
    this.promptKind = "main";
    this.promptVisible = false;
    this.replyPromptText = "";
    this.pendingPromptToken = false;
    this.pendingInitialPromptGap = snapshot.pendingInitialPromptGap;
    this.lastWriteEndedWithNewline = snapshot.lastWriteEndedWithNewline;
    this.hasReceivedOutput = snapshot.hasReceivedOutput;
    this.backendChildPid = snapshot.backendChildPid;
    this.inputState.reset();

    this.terminalState.dispose();
    this.terminalState = this.createReplayTerminal();
    this.hydrateReplayTerminal(snapshot.replay);
  }

  private hydrateReplayTerminal(snapshot: PersistedReplaySnapshot): void {
    if (snapshot.lines.length === 0) {
      return;
    }

    const lines = snapshot.lines.map((line) => this.trimReplayLineRight(line));
    lines.forEach((line, index) => {
      this.terminalState._core._writeBuffer.writeSync(line);
      if (index < lines.length - 1) {
        this.terminalState._core._writeBuffer.writeSync("\r\n");
      }
    });

    const deltaUp = snapshot.finalRow - snapshot.cursorRow;
    if (deltaUp > 0) {
      this.terminalState._core._writeBuffer.writeSync(`\x1b[${deltaUp}A`);
    }
    this.terminalState._core._writeBuffer.writeSync(`\r\x1b[${snapshot.cursorCol + 1}G`);
  }

  private loadSettings(): void {
    const config = vscode.workspace.getConfiguration("r.console");
    this.autoMatch = config.get<boolean>("autoMatch", true);
    const tabSize = config.get<number>("tabSize", 2);
    this.tabSize = Number.isSafeInteger(tabSize) ? Math.max(0, tabSize) : 2;
    this.pipeOperator =
      config.get<string>("pipeOperator", "|>") === "%>%" ? "%>%" : "|>";
  }

  private runtimeHost(): RuntimeHost {
    return this.runtimeHostAdapter;
  }

  private createRuntimeHost(): RuntimeHost {
    const self = this;

    const host: RuntimeHost = {
      get options() {
        return self.options;
      },
      set options(value) {
        self.options = value;
      },
      get extensionPath() {
        return self.extensionPath;
      },
      set extensionPath(value) {
        self.extensionPath = value;
      },
      get attachment() { return self.attachment; },
      get registerRuntime() { return self.registerRuntime; },
      hasPendingInput: () => self.inBracketPaste || Boolean(self.pendingProgrammaticInput) ||
        self.pendingConsoleInputLines.length > 0 || self.submissionQueue.length > 0,
      get runtimeBackend() {
        return self.runtimeBackend;
      },
      set runtimeBackend(value) {
        self.runtimeBackend = value;
      },
      get rProcess() {
        return self.rProcess;
      },
      set rProcess(value) {
        self.rProcess = value;
      },
      get backendChildPid() {
        return self.backendChildPid;
      },
      set backendChildPid(value) {
        self.backendChildPid = value;
      },
      get dimensions() {
        return self.dimensions;
      },
      set dimensions(value) {
        self.dimensions = value;
      },
      get mode() {
        return self.mode;
      },
      set mode(value) {
        self.mode = value;
      },
      get promptReady() {
        return self.promptReady;
      },
      set promptReady(value) {
        self.promptReady = value;
      },
      get promptKind() {
        return self.promptKind;
      },
      set promptKind(value) {
        self.promptKind = value;
      },
      get promptVisible() {
        return self.promptVisible;
      },
      set promptVisible(value) {
        self.promptVisible = value;
      },
      get replyPromptText() {
        return self.replyPromptText;
      },
      set replyPromptText(value) {
        self.replyPromptText = value;
      },
      get pendingPromptToken() {
        return self.pendingPromptToken;
      },
      set pendingPromptToken(value) {
        self.pendingPromptToken = value;
      },
      get pendingInitialPromptGap() {
        return self.pendingInitialPromptGap;
      },
      set pendingInitialPromptGap(value) {
        self.pendingInitialPromptGap = value;
      },
      get submissionPending() {
        return self.submissionPending;
      },
      set submissionPending(value) {
        self.submissionPending = value;
      },
      get awaitingExecutionStart() {
        return self.awaitingExecutionStart;
      },
      set awaitingExecutionStart(value) {
        self.awaitingExecutionStart = value;
      },
      get lastWriteEndedWithNewline() {
        return self.lastWriteEndedWithNewline;
      },
      set lastWriteEndedWithNewline(value) {
        self.lastWriteEndedWithNewline = value;
      },
      get hasReceivedOutput() {
        return self.hasReceivedOutput;
      },
      set hasReceivedOutput(value) {
        self.hasReceivedOutput = value;
      },
      get sessionHostConnected() {
        return self.sessionHostConnected;
      },
      set sessionHostConnected(value) {
        self.sessionHostConnected = value;
      },
      get activeSubmission() {
        return self.activeSubmission;
      },
      set activeSubmission(value) {
        self.activeSubmission = value;
      },
      get submissionQueue() {
        return self.submissionQueue;
      },
      set submissionQueue(value) {
        self.submissionQueue = value;
      },
      get submissionGeneration() {
        return self.submissionGeneration;
      },
      set submissionGeneration(value) {
        self.submissionGeneration = value;
      },
      cancelPendingSubmissions: () => self.cancelPendingSubmissions(),
      get historyBrowsing() {
        return self.historyBrowsing;
      },
      set historyBrowsing(value) {
        self.historyBrowsing = value;
      },
      get historyCollapsed() {
        return self.historyCollapsed;
      },
      set historyCollapsed(value) {
        self.historyCollapsed = value;
      },
      get inputState() {
        return self.inputState;
      },
      set inputState(value) {
        self.inputState = value;
      },
      get syntax() {
        return self.syntax;
      },
      set syntax(value) {
        self.syntax = value;
      },
      get renderer() {
        return self.renderer;
      },
      set renderer(value) {
        self.renderer = value;
      },
      get lang() {
        return self.lang;
      },
      set lang(value) {
        self.lang = value;
      },
      get writeEmitter() {
        return self.writeEmitter;
      },
      set writeEmitter(value) {
        self.writeEmitter = value;
      },
      get closeEmitter() {
        return self.closeEmitter;
      },
      set closeEmitter(value) {
        self.closeEmitter = value;
      },
      get nameEmitter() {
        return self.nameEmitter;
      },
      set nameEmitter(value) {
        self.nameEmitter = value;
      },
      clearPendingInputFlushTimer: () => self.clearPendingInputFlushTimer(),
      clearPromptRenderTimer: () => self.clearPromptRenderTimer(),
      clearReplyPromptRenderTimer: () => self.clearReplyPromptRenderTimer(),
      clearPendingConsoleInput: () => self.clearPendingConsoleInput(),
      captureVisibleInputForReplay: () => self.captureVisibleInputForReplay(),
      sendPendingConsoleInput: (kind) => self.sendPendingConsoleInput(kind),
      schedulePrompt: () => self.schedulePrompt(),
      scheduleReplyPrompt: () => self.scheduleReplyPrompt(),
      clearInputRender: () => self.clearInputRender(),
      renderInput: () => self.renderInput(),
      recordOutputActivity: () => self.recordOutputActivity(),
      isSessionProtocolActive: () => self.isSessionProtocolActive(),
      startNextSubmission: () => self.startNextSubmission(),
      finishActiveSubmission: () => self.finishActiveSubmission(),
      getDisplayPid: () => self.getDisplayPid(),
      getTerminalName: () => self.getTerminalName(),
      notifyDisplayPidChanged: () => self.notifyDisplayPidChanged(),
      onSessionDataChanged: (data) => self.onSessionDataChanged(data),
    };

    return host;
  }

  public refreshAppearance(): void {
    this.loadSettings();
    this.syntax.invalidateTheme();

    if (!this.promptVisible) {
      return;
    }

    this.clearInputRender();
    this.promptVisible = false;

    if (this.mode === "reply") {
      this.showReplyPrompt();
      return;
    }

    if (this.mode === "ready" && this.promptReady) {
      this.showPrompt();
    }
  }

  public insertPipeOperator(): void {
    if (this.mode !== "ready" || !this.promptReady) {
      return;
    }

    this.ensureReadyPromptVisibleForInput();
    this.escPendingClear = false;
    this.expandForEdit();
    this.inputState.insertText(` ${this.pipeOperator} `);
    this.scheduleInlineCompletion();
    this.renderInput();
  }

  public triggerCompletion(): void {
    if (this.mode !== "ready" || !this.promptReady) {
      return;
    }

    this.ensureReadyPromptVisibleForInput();
    this.escPendingClear = false;
    this.expandForEdit();
    if (this.inlineCompletionMode() === "inline") return;
    this.dismissInlineCompletion();
    void this.handleAutocomplete(true);
  }

  private isSessionProtocolActive(): boolean {
    return Boolean(
      this.rProcess &&
        this.runtimeBackend &&
        this.sessionHostConnected &&
        this.runtimeBackend.canUseSessionCommands(this.rProcess)
    );
  }

  open(initialDimensions: vscode.TerminalDimensions | undefined): void {
    if (initialDimensions) {
      this.dimensions = initialDimensions;
      this.syncReplayTerminalSize();
    }

    // Clipboard paste must stay distinguishable from Enter and editor sends.
    this.writeEmitter.fire("\x1b[?2004h");

    if (this.attachment?.closing || this.permanentClose) return;
    const runtimeWasRunning = this.isRunning();
    if (!runtimeWasRunning && this.restoringPersistentSession) {
      if (this.attachment.state === "pending") {
        if (this.rProcess) this.runtimeBackend?.detach(this.rProcess);
        this.attachment.fail("runtime", "The original R runtime is no longer available for reattachment.");
      }
      return;
    }
    if (!runtimeWasRunning && this.attachment?.failure?.stage === "runtime") return;
    if (!runtimeWasRunning) {
      this.startR();
    }
    // The terminal owns one language server for its full UI lifetime. Runtime
    // start and attach events must not replace it.
    if (runtimeWasRunning || this.mode !== "closed") {
      void this.lang.start();
    }
    if (!runtimeWasRunning) {
      return;
    }

    const hadPromptVisible = this.promptVisible;
    this.restoreTerminalState();
    const terminalName = this.getTerminalName();
    // Defer the name update: VSCode drops nameEmitter events fired
    // synchronously during open() because the terminal UI hasn't attached yet.
    setTimeout(() => {
      this.nameEmitter.fire(terminalName);
      this.notifyDisplayPidChanged();
    }, 0);

    if (hadPromptVisible) {
      this.promptVisible = false;
      if (this.mode === "reply") {
        this.showReplyPrompt();
        return;
      }
      if (this.mode === "ready" && this.promptReady) {
        this.showPrompt();
        return;
      }
    }

    if (this.mode === "reply") {
      if (!this.promptVisible) {
        this.scheduleReplyPrompt();
      }
      return;
    }

    if (!this.promptVisible && this.mode === "ready" && this.promptReady && this.pendingPromptToken) {
      this.schedulePrompt();
    }
  }

  close(): void {
    // VS Code closes the view before the extension can ask for confirmation.
  }

  setDimensions(dimensions: vscode.TerminalDimensions): void {
    const previous = this.dimensions;
    const hadVisiblePrompt = this.promptVisible;
    const changed =
      dimensions.columns !== previous.columns || dimensions.rows !== previous.rows;

    if (!changed) {
      return;
    }

    if (hadVisiblePrompt) {
      this.promptVisible = false;
    }

    if (hadVisiblePrompt && this.mode === "ready" && this.promptReady && this.inlineCompletion.visible) {
      this.inlineCompletion.endScroll();
      this.inlinePressedChoice = undefined;
      this.inlineBoxTop = undefined;
      this.inlineSuggestionRowCount = 0;
    } else {
      this.dismissInlineCompletion(false);
    }
    this.inlineOverlay = undefined;
    this.dimensions = dimensions;

    this.syncReplayTerminalSize();

    if (!this.rProcess) {
      return;
    }

    if (this.isSessionProtocolActive()) {
      this.runtimeBackend?.sendSessionCommand(this.rProcess, {
        type: "set-width",
        columns: dimensions.columns,
      });
    }

    this.repaintAfterResize(hadVisiblePrompt);

    if (!this.promptVisible && this.mode === "ready" && this.promptReady && this.pendingPromptToken) {
      this.schedulePrompt();
    }
  }

  private onInputChanged(): void {
    if (this.inputChangeScheduled) return;
    this.inputChangeScheduled = true;
    // Recheck after the complete edit, including reset-and-replace history edits.
    queueMicrotask(() => {
      this.inputChangeScheduled = false;
      if (this.mode === "ready" && this.inputState.text.length === 0 &&
          !this.runtimeHost().hasPendingInput?.()) {
        notifyRuntimeInputChanged(this.runtimeHost());
      }
    });
  }

  handleInput(data: string): void {
    if (this.attachment?.closing) return;
    if (this.consumeBufferedProgrammaticInput(data)) {
      return;
    }
    if (this.shouldBufferProgrammaticInput(data)) {
      this.bufferProgrammaticInput(data);
      return;
    }
    if (this.shouldHandleAsProgrammaticSubmission(data)) {
      this.queueProgrammaticSubmission(data);
      return;
    }
    if (this.shouldHandleAsNestedProgrammaticReply(data)) {
      this.sendNestedReplyInput(`${this.inputState.text}${data}`);
      return;
    }
    if (this.mode === "executing" && this.isSessionProtocolActive() && data.includes("\x03")) {
      this.interruptR();
      return;
    }
    const actions = this.keyProcessor.parseInputChunk(data);
    for (const action of actions) {
      this.applyKeyAction(action);
    }
    // Completing an empty paste can make input safe without changing its text.
    if (this.inputState.text.length === 0) this.onInputChanged();
  }

  private consumeBufferedProgrammaticInput(data: string): boolean {
    if (this.pendingProgrammaticInput.length === 0 && !this.pendingInputFlushTimer) {
      return false;
    }

    // VS Code may deliver sendText(text, true) to custom terminals as a text
    // chunk followed by Enter in a separate handleInput call on Windows.
    const combined = `${this.pendingProgrammaticInput}${data}`;
    if (this.shouldHandleAsProgrammaticSubmission(combined)) {
      this.pendingProgrammaticInput = "";
      this.clearPendingInputFlushTimer();
      this.queueProgrammaticSubmission(combined);
      return true;
    }

    if (this.shouldBufferProgrammaticInput(data)) {
      this.bufferProgrammaticInput(data);
      return true;
    }

    const buffered = this.pendingProgrammaticInput;
    this.pendingProgrammaticInput = "";
    this.clearPendingInputFlushTimer();
    this.flushBufferedProgrammaticInput(buffered);
    return false;
  }

  private shouldHandleAsProgrammaticSubmission(data: string): boolean {
    if (!this.canAcceptProgrammaticSubmission()) {
      return false;
    }

    const normalized = this.normalizeProgrammaticInput(data);
    return (
      normalized.includes("\n") &&
      normalized.trim().length > 0 &&
      !normalized.includes("\x1b") &&
      !normalized.includes("\x03")
    );
  }

  private shouldHandleAsNestedProgrammaticReply(data: string): boolean {
    if (this.inBracketPaste || this.keyProcessor.hasPendingEscapeSequence ||
      this.mode !== "reply" || !this.inputState.isAtEnd) {
      return false;
    }

    const normalized = this.normalizeProgrammaticInput(data);
    const fullReplyText = this.stripFinalInputNewline(`${this.inputState.text}${normalized}`);
    return (
      // Submission requires a newline in this event; the draft may contain pasted newlines.
      normalized.includes("\n") &&
      fullReplyText.includes("\n") &&
      !normalized.includes("\x1b") &&
      !normalized.includes("\x03")
    );
  }

  private shouldBufferProgrammaticInput(data: string): boolean {
    if (!this.canAcceptProgrammaticSubmission()) {
      return false;
    }

    const normalized = this.normalizeProgrammaticInput(data);
    return normalized.length > 1 && this.isPlainTextInputChunk(normalized);
  }

  private canAcceptProgrammaticSubmission(): boolean {
    return (
      !this.inBracketPaste &&
      !this.keyProcessor.hasPendingEscapeSequence &&
      this.mode !== "closed" &&
      this.mode !== "reply" &&
      this.inputState.text.length === 0 &&
      this.inputState.isAtEnd
    );
  }

  private normalizeProgrammaticInput(data: string): string {
    return data.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  }

  private stripFinalInputNewline(data: string): string {
    // The final newline is the Enter that submits the current reply; only
    // earlier newlines represent additional queued prompt replies.
    return data.endsWith("\n") ? data.slice(0, -1) : data;
  }

  private isPlainTextInputChunk(data: string): boolean {
    if (!data || data.includes("\n") || data.includes("\x1b") || data.includes("\x03")) {
      return false;
    }

    for (const ch of data) {
      const code = ch.charCodeAt(0);
      if (code < 32 || code === 127) {
        return false;
      }
    }

    return true;
  }

  private bufferProgrammaticInput(data: string): void {
    this.pendingProgrammaticInput += data;
    this.clearPendingInputFlushTimer();
    this.pendingInputFlushTimer = setTimeout(() => {
      this.pendingInputFlushTimer = null;
      const buffered = this.pendingProgrammaticInput;
      this.pendingProgrammaticInput = "";
      if (!buffered) {
        return;
      }
      this.flushBufferedProgrammaticInput(buffered);
    }, this.getProgrammaticSubmissionFlushDelay());
  }

  private getProgrammaticSubmissionFlushDelay(): number {
    const configuredDelay = vscode.workspace.getConfiguration("r").get<number>("rtermSendDelay", 8) ?? 8;
    const sendDelay = Number.isFinite(configuredDelay) ? Math.max(0, configuredDelay) : 8;
    return Math.max(40, sendDelay * 4);
  }

  private flushBufferedProgrammaticInput(data: string): void {
    if (!data) {
      return;
    }

    if (this.mode !== "ready" || !this.promptReady) {
      this.pendingProgrammaticInput = data;
      this.clearPendingInputFlushTimer();
      this.pendingInputFlushTimer = setTimeout(() => {
        this.pendingInputFlushTimer = null;
        const buffered = this.pendingProgrammaticInput;
        this.pendingProgrammaticInput = "";
        if (!buffered) {
          return;
        }
        this.flushBufferedProgrammaticInput(buffered);
      }, this.getProgrammaticSubmissionFlushDelay());
      return;
    }

    this.applyKeyAction({ type: "text", text: data });
  }

  private queueProgrammaticSubmission(data: string): void {
    // Continuation cursors must use the same normalized source as parsing.
    const submission = this.normalizeProgrammaticInput(stripBracketedPasteMarkers(data));
    // The reservation is synchronous; a later Enter or paste cannot overtake it.
    const slot = reserveRuntimeSubmission(this.runtimeHost(), submission);
    const generation = this.submissionGeneration;
    this.programmaticSubmissionQueue = this.programmaticSubmissionQueue.then(
      () => this.handleProgrammaticSubmission(submission, slot, generation),
      () => this.handleProgrammaticSubmission(submission, slot, generation)
    );
  }

  private async handleProgrammaticSubmission(
    data: string,
    slot?: Submission,
    generation: number = this.submissionGeneration
  ): Promise<void> {
    if (generation !== this.submissionGeneration || this.mode === "closed") return;
    const normalized = stripBracketedPasteMarkers(data)
      .replace(/\r\n/g, "\n")
      .replace(/\r/g, "\n");
    // Preserve an incomplete source tail, including its trailing continuation newline.
    const submission = normalized;
    // Even an empty reserved batch must release its parsing position.

    this.historyBrowsing = false;
    this.savedHistoryInput = undefined;
    this.historyCollapsed = true;
    this.escPendingClear = false;
    this.rHistory.resetIndex();
    await this.enqueueRSubmission(submission, false, slot);
  }

  private sendNestedReplyInput(text: string): void {
    const normalized = this.stripFinalInputNewline(
      stripBracketedPasteMarkers(text)
        .replace(/\r\n/g, "\n")
        .replace(/\r/g, "\n")
    );
    const lines = normalized.split("\n");
    const firstLine = lines.shift() ?? "";
    this.pendingConsoleInputLines.push(...lines);

    this.sendNestedReplyLine(firstLine);
  }

  private clearPendingConsoleInput(): void {
    this.pendingConsoleInputLines = [];
  }

  private sendPendingConsoleInput(kind: "top-level" | "nested"): boolean {
    if (this.mode === "closed") {
      return false;
    }

    const line = this.pendingConsoleInputLines.shift();
    if (line === undefined) {
      return false;
    }

    if (kind === "nested") {
      this.sendNestedReplyLine(line);
      return true;
    }

    void this.enqueueRSubmission(line, true);
    return true;
  }

  private sendNestedReplyLine(line: string): void {
    this.historyBrowsing = false;
    this.savedHistoryInput = undefined;
    this.historyCollapsed = true;
    this.escPendingClear = false;
    this.rHistory.resetIndex();
    this.inputState.text = line;
    this.inputState.cursorToEnd();

    if (this.promptVisible) {
      this.renderInput();
    } else {
      this.showReplyPrompt();
    }

    this.sendReadlineReply(line);
  }

  private captureVisibleInputForReplay(): void {
    if (!this.promptVisible) {
      return;
    }

    const lines = this.inputState.lines;
    const styledLines = this.syntax.snapshotNow(lines);
    const continuationPad = "  ";

    styledLines.forEach((line, index) => {
      if (index > 0) {
        this.terminalState._core._writeBuffer.writeSync("\r\n");
      }
      const prompt =
        index === 0
          ? `${ANSI.reset}${this.renderer.promptColor}${this.renderer.promptText}${ANSI.reset}`
          : this.renderer.continuationPromptText === null
            ? continuationPad
            : `${ANSI.reset}${this.renderer.continuationPromptColor}${this.renderer.continuationPromptText}${ANSI.reset}`;
      this.terminalState._core._writeBuffer.writeSync(`${prompt}${line}`);
    });
  }

  private applyKeyAction(action: KeyAction): void {
    if (this.mode === "closed") {
      return;
    }

    const readyForInput = this.mode === "ready" && this.promptReady;
    if (!readyForInput && action.type === "ctrl_d") {
      this.closeOnEmptyInput();
      return;
    }

    if (this.mode === "executing" || this.mode === "starting") {
      if (action.type === "ctrl_c") {
        this.interruptR();
      }
      return;
    }

    if (this.mode === "reply") {
      this.ensureReplyPromptVisibleForInput();
      this.handleReplyInputAction(action);
      return;
    }

    if (!readyForInput) {
      return;
    }

    this.ensureReadyPromptVisibleForInput();

    if (action.type === "cursor-report") {
      if (this.inlineCompletion?.hasRenderedRows) {
        this.inlineBoxTop = this.inlineOverlay ? action.row + 1 :
          action.row - this.renderer.cursorRowFromTop + this.renderer.suggestionStartRow;
      }
      return;
    }
    if (action.type === "mouse-move") {
      if (this.inlineCompletion.dragging && this.inlineBoxTop !== undefined) {
        this.inlineCompletion.dragScroll(action.row - this.inlineBoxTop);
        this.renderInput();
      } else {
        // Moving away from a pressed candidate must not accept it on release.
        this.inlinePressedChoice = undefined;
      }
      return;
    }
    if (action.type === "mouse") {
      const boxRow = this.inlineBoxTop === undefined ? -1 : action.row - this.inlineBoxTop;
      if (!action.pressed && this.inlineCompletion.dragging) {
        this.inlineCompletion.endScroll();
        this.inlinePressedChoice = undefined;
        return;
      }
      const group = this.inlineCompletion.groupButton(boxRow, action.col);
      if (group !== undefined) {
        this.inlinePressedChoice = undefined;
        if (action.pressed) {
          this.inlineCompletion.activateGroup(group);
          this.renderInput();
        }
        return;
      }
      const page = this.inlineCompletion.pageButton(boxRow, action.col);
      if (page !== undefined) {
        this.inlinePressedChoice = undefined;
        if (action.pressed) {
          this.inlineCompletion.page(page);
          this.renderInput();
        }
        return;
      }
      if (this.inlineCompletion.isScrollbar(boxRow, action.col)) {
        this.inlinePressedChoice = undefined;
        if (action.pressed) {
          this.inlineCompletion.startScroll(boxRow);
          this.renderInput();
        }
        return;
      }
      const item = this.inlineBoxTop === undefined ? undefined :
        this.inlineCompletion.hitTest(action.row - this.inlineBoxTop, action.col);
      if (action.pressed) {
        this.inlinePressedChoice = item;
      } else {
        const pressed = this.inlinePressedChoice;
        this.inlinePressedChoice = undefined;
        if (item && item === pressed &&
          item.snapshotInput === this.inputState.currentLine &&
          item.snapshotCursor === this.inputState.cursorCol) {
          this.dismissInlineCompletion();
          this.applyCompletion(item);
        }
      }
      return;
    }
    if (action.type === "wheel") {
      if (this.inlineBoxTop !== undefined &&
          (this.inlineCompletion.contains(action.row - this.inlineBoxTop, action.col) ||
            this.inlineCompletion.isScrollbar(action.row - this.inlineBoxTop, action.col))) {
        this.inlineCompletion.scroll(action.dir === "up" ? -3 : 3);
        this.renderInput();
      } else {
        // Terminal-wide SGR mouse reporting consumes ordinary wheel input.
        // Forward outside-wheel events to VS Code's scrollback navigation.
        void vscode.commands.executeCommand(action.dir === "up"
          ? "workbench.action.terminal.scrollUpPage"
          : "workbench.action.terminal.scrollDownPage");
      }
      return;
    }
    if (this.inlineCompletion?.visible) {
      if (action.type === "arrow" && (action.dir === "up" || action.dir === "down")) {
        this.inlineCompletion.move(action.dir === "up" ? -1 : 1);
        this.renderInput();
        return;
      }
      if (action.type === "page") {
        this.inlineCompletion.page(action.dir === "up" ? -1 : 1);
        this.renderInput();
        return;
      }
      if (action.type === "tab" || action.type === "enter") {
        if (action.type === "enter" && !vscode.workspace.getConfiguration("r.console")
          .get<boolean>("inlineCompletion.acceptOnEnter", true)) {
          this.dismissInlineCompletion();
          void this.handleEnterKey();
          return;
        }
        const item = this.inlineCompletion.current();
        const isCurrent = item?.snapshotInput === this.inputState.currentLine &&
          item.snapshotCursor === this.inputState.cursorCol;
        if (item && isCurrent) {
          this.dismissInlineCompletion();
          this.applyCompletion(item);
        } else {
          this.requestInlineCompletion(true);
        }
        return;
      }
      if (action.type === "escape") {
        this.dismissInlineCompletion();
        return;
      }
    }
    if (this.inlineCompletion) {
      if (action.type === "text" || action.type === "backspace" || action.type === "delete") {
        this.inlineCompletion.invalidate(action.type === "backspace");
      } else {
        this.dismissInlineCompletion();
      }
    }

    if (action.type !== "escape") {
      this.escPendingClear = false;
    }

    switch (action.type) {
      case "paste-start":
        this.inBracketPaste = true;
        this.pasteBuffer = "";
        return;
      case "paste-end":
        this.inBracketPaste = false;
        this.handlePasteEnd();
        return;
      case "text":
        if (this.inBracketPaste) {
          this.pasteBuffer += action.text;
          return;
        }
        this.expandForEdit();
        this.handleTextInsert(action.text);
        this.scheduleInlineCompletion();
        this.renderInput();
        return;
      case "enter":
        void this.handleEnterKey();
        return;
      case "arrow":
        this.handleArrow(action.dir);
        return;
      case "backspace":
        this.expandForEdit();
        this.handleBackspace();
        this.scheduleInlineCompletion();
        this.renderInput();
        return;
      case "delete":
        this.expandForEdit();
        if (!this.inputState.isAtEnd) {
          this.inputState.deleteAfterCursor();
          this.scheduleInlineCompletion();
          this.renderInput();
        }
        return;
      case "home":
      case "ctrl_a":
        this.expandForEdit();
        this.inputState.cursorPosition += this.inputState.getStartOfLinePosition();
        this.renderInput();
        return;
      case "end":
      case "ctrl_e":
        this.expandForEdit();
        this.inputState.cursorPosition += this.inputState.getEndOfLinePosition();
        this.renderInput();
        return;
      case "word-left": {
        this.expandForEdit();
        const left = this.inputState.currentLineBeforeCursor;
        const match = left.match(/[\w.]+$/);
        const delta = match ? match[0].length : 1;
        this.inputState.cursorLeft(delta);
        this.renderInput();
        return;
      }
      case "word-right": {
        this.expandForEdit();
        const right = this.inputState.currentLineAfterCursor;
        const match = right.match(/^[\w.]+/);
        const delta = match ? match[0].length : 1;
        this.inputState.cursorRight(delta);
        this.renderInput();
        return;
      }
      case "tab": {
        this.expandForEdit();
        const beforeCursor = this.inputState.currentLineBeforeCursor;
        if (/^\s*$/.test(beforeCursor)) {
          this.inputState.insertText(" ".repeat(this.tabSize));
          this.renderInput();
        } else {
          if (this.inlineCompletionMode() === "inline") this.requestInlineCompletion(true);
          else void this.handleAutocomplete();
        }
        return;
      }
      case "completion":
        this.triggerCompletion();
        return;
      case "backtab": {
        this.expandForEdit();
        const beforeCursor = this.inputState.currentLineBeforeCursor;
        const leadingSpaces = beforeCursor.match(/^\s*/)?.[0].length ?? 0;
        if (leadingSpaces > 0) {
          const toRemove = Math.min(this.tabSize, leadingSpaces);
          const cursorCol = this.inputState.cursorCol;
          this.inputState.cursorPosition -= cursorCol;
          this.inputState.deleteAfterCursor(toRemove);
          this.inputState.cursorPosition += Math.max(0, cursorCol - toRemove);
          this.renderInput();
        }
        return;
      }
      case "ctrl_r":
        this.reverseSearch();
        return;
      case "history":
        void this.showHistoryPicker();
        return;
      case "ctrl_l":
        // A visual clear starts a fresh history-navigation/search sequence.
        // Otherwise Up and Ctrl+R can remain stuck at an exhausted index
        // until the next command submission resets it.
        this.rHistory.resetIndex();
        this.historyBrowsing = false;
        this.savedHistoryInput = undefined;
        this.historyCollapsed = true;
        this.lastSearchTerm = "";
        this.escPendingClear = false;
        if (this.promptVisible) {
          this.clearInputRender();
          this.promptVisible = false;
        }
        this.withTerminalStateCaptureSuppressed(() => {
          this.writeEmitter.fire("\x1b[H\x1b[2J\x1b[3J");
        });
        // Ctrl+L is a hard visual reset. Drop the replay buffer too so old
        // output cannot reappear on resize or terminal reattach.
        this.terminalState = this.createReplayTerminal();
        this.replayStartAbsoluteRow = 0;
        this.lastWriteEndedWithNewline = true;
        this.pendingInitialPromptGap = false;
        this.renderer.renderedLineCount = 1;
        this.renderer.cursorRowFromTop = 0;
        if (this.promptReady) {
          this.renderInputFresh(this.buildCurrentInputRenderPlan());
          this.promptVisible = true;
        }
        return;
      case "escape":
        if (this.historyBrowsing) {
          if (!this.historyCollapsed) {
            this.clearInputRender();
            this.historyCollapsed = true;
            this.inputState.cursorToEnd();
            this.renderInput();
            this.escPendingClear = true;
          } else if (this.inputState.text.length > 0) {
            if (this.escPendingClear) {
              this.clearInputRender();
              this.historyBrowsing = false;
              this.savedHistoryInput = undefined;
              this.historyCollapsed = true;
              this.inputState.reset();
              this.rHistory.resetIndex();
              this.renderInput();
              this.escPendingClear = false;
            } else {
              this.escPendingClear = true;
            }
          } else {
            this.historyBrowsing = false;
            this.savedHistoryInput = undefined;
            this.historyCollapsed = true;
            this.rHistory.resetIndex();
            this.escPendingClear = false;
          }
        } else if (this.inputState.text.length > 0) {
          if (this.escPendingClear) {
            this.clearInputRender();
            this.inputState.reset();
            this.renderInput();
            this.escPendingClear = false;
          } else {
            this.escPendingClear = true;
          }
        }
        return;
      case "ctrl_c":
        this.cancelPendingSubmissions();
        if (this.inputState.text.length > 0) {
          this.clearInputRender();
          this.inputState.reset();
          this.historyBrowsing = false;
          this.savedHistoryInput = undefined;
          this.historyCollapsed = true;
          this.rHistory.resetIndex();
          this.renderInput();
        }
        return;
      case "ctrl_d":
        this.closeOnEmptyInput();
        return;
      case "ctrl_n":
        if (this.historyBrowsing && this.historyCollapsed) {
          this.navigateHistory(1);
        } else {
          const result = this.inputState.autoDown(this.getInputRenderMetrics());
          if (result === "history") {
            this.navigateHistory(1);
          } else {
            this.renderInput();
          }
        }
        return;
      case "ctrl_p":
        if (this.historyBrowsing && this.historyCollapsed) {
          this.navigateHistory(-1);
        } else {
          const result = this.inputState.autoUp(this.getInputRenderMetrics());
          if (result === "history") {
            this.navigateHistory(-1);
          } else {
            this.renderInput();
          }
        }
        return;
      default:
        return;
    }
  }

  private expandForEdit(): void {
    if (this.historyBrowsing && this.historyCollapsed) {
      this.clearInputRender();
      this.historyCollapsed = false;
    }
  }

  private handleArrow(dir: "up" | "down" | "left" | "right"): void {
    if (dir === "up") {
      if (this.historyBrowsing && this.historyCollapsed) {
        this.navigateHistory(-1);
        return;
      }
      const result = this.inputState.autoUp(this.getInputRenderMetrics());
      if (result === "history") {
        this.navigateHistory(-1);
      } else {
        this.renderInput();
      }
      return;
    }
    if (dir === "down") {
      if (this.historyBrowsing && this.historyCollapsed) {
        this.navigateHistory(1);
        return;
      }
      const result = this.inputState.autoDown(this.getInputRenderMetrics());
      if (result === "history") {
        this.navigateHistory(1);
      } else {
        this.renderInput();
      }
      return;
    }
    if (dir === "left" || dir === "right") {
      this.expandForEdit();
      if (dir === "left") {
        this.inputState.cursorLeft();
      } else {
        this.inputState.cursorRight();
      }
      this.renderInput();
    }
  }

  private handleBackspace(): void {
    if (this.inputState.isAtStart) {
      return;
    }

    if (this.autoMatch && this.inputState.isBetweenMatchingPair()) {
      this.inputState.deleteAfterCursor();
      this.inputState.deleteBeforeCursor();
      return;
    }

    const beforeOnLine = this.inputState.currentLineBeforeCursor;
    if (this.tabSize > 0 && /^\s+$/.test(beforeOnLine)) {
      const toDelete = Math.min(this.tabSize, beforeOnLine.length);
      this.inputState.deleteBeforeCursor(toDelete);
      return;
    }

    this.inputState.deleteBeforeCursor();
  }

  private handleTextInsert(text: string): void {
    if (text.length === 1) {
      const handled = this.handleAutoBracket(text);
      if (handled) {
        return;
      }
    }

    this.inputState.insertText(text);
  }

  private handleAutoBracket(ch: string): boolean {
    if (!this.autoMatch) {
      if (this.inputState.isClosingBracket(ch)) {
        const dedent = this.inputState.calculateClosingBracketDedent(this.tabSize);
        if (dedent > 0) {
          this.inputState.deleteBeforeCursor(dedent);
        }
        this.inputState.insertText(ch);
        return true;
      }
      return false;
    }

    const closingBracket = this.inputState.getClosingBracket(ch);

    if (closingBracket && !this.inputState.isInString() && this.inputState.canAutoCloseBracket()) {
      if ((ch === '"' || ch === "'" || ch === "`") && this.inputState.currentChar === ch) {
        this.inputState.cursorRight();
        return true;
      }
      this.inputState.insertText(ch + closingBracket);
      this.inputState.cursorLeft();
      return true;
    }

    if (this.inputState.isClosingBracket(ch) && this.inputState.currentChar === ch) {
      this.inputState.cursorRight();
      return true;
    }

    if (this.inputState.isClosingBracket(ch)) {
      const dedent = this.inputState.calculateClosingBracketDedent(this.tabSize);
      if (dedent > 0) {
        this.inputState.deleteBeforeCursor(dedent);
      }
      this.inputState.insertText(ch);
      return true;
    }

    return false;
  }

  private handlePasteEnd(): void {
    if (!this.pasteBuffer) return;
    const content = stripBracketedPasteMarkers(this.pasteBuffer).replace(/\r\n?/g, "\n");
    this.pasteBuffer = "";
    // Like history recall, paste only changes the editable input. Enter submits it.
    this.expandForEdit();
    this.inputState.insertText(content);
    this.renderInput();
  }

  private handleReplyInputAction(action: KeyAction): void {
    switch (action.type) {
      case "ctrl_c":
        this.interruptR();
        return;
      case "paste-start":
        this.inBracketPaste = true;
        this.pasteBuffer = "";
        return;
      case "paste-end":
        this.inBracketPaste = false;
        this.handlePasteEnd();
        return;
      case "text":
        if (this.inBracketPaste) {
          this.pasteBuffer += action.text;
          return;
        }
        this.inputState.insertText(action.text);
        this.renderInput();
        return;
      case "backspace":
        if (!this.inputState.isAtStart) {
          this.inputState.deleteBeforeCursor();
          this.renderInput();
        }
        return;
      case "delete":
        if (!this.inputState.isAtEnd) {
          this.inputState.deleteAfterCursor();
          this.renderInput();
        }
        return;
      case "arrow":
        if (action.dir === "left") {
          this.inputState.cursorLeft();
        } else if (action.dir === "right") {
          this.inputState.cursorRight();
        }
        this.renderInput();
        return;
      case "home":
      case "ctrl_a":
        this.inputState.cursorPosition += this.inputState.getStartOfLinePosition();
        this.renderInput();
        return;
      case "end":
      case "ctrl_e":
        this.inputState.cursorPosition += this.inputState.getEndOfLinePosition();
        this.renderInput();
        return;
      case "enter": {
        const reply = this.inputState.text;
        this.sendNestedReplyInput(`${reply}\n`);
        return;
      }
      default:
        return;
    }
  }

  private async handleEnterKey(): Promise<void> {
    if (this.mode !== "ready") {
      return;
    }

    if (this.inputState.isBetweenCurlyBraces()) {
      const indent = this.inputState.calculateNewLineIndent(this.tabSize);
      const baseIndent = " ".repeat(Math.max(0, indent - this.tabSize));
      const newIndent = " ".repeat(indent);
      this.inputState.insertText("\n" + newIndent + "\n" + baseIndent);
      this.inputState.cursorPosition -= baseIndent.length + 1;
      this.renderInput();
      return;
    }

    const fullText = this.inputState.text;
    // Enter consumes only the current editable snapshot. Subsequent typing is independent.
    const indent = this.inputState.cursorCol === 0
      ? "" : " ".repeat(this.inputState.calculateNewLineIndent(this.tabSize));
    // An empty Enter can still belong to an earlier incomplete reservation.
    // Keep it in order until parsing decides whether it is a continuation.
    if (!fullText.trim() && this.submissionQueue.length === 0) {
      this.inputState.reset();
      if (this.promptVisible) {
        this.clearInputRender();
        this.promptVisible = false;
      }
      // Write the styled empty-prompt line unsuppressed so it is captured into
      // terminalState. Without this, only a bare \r\n was recorded there, and
      // the "R> " characters would disappear from the visible screen after a
      // resize replay (which rebuilds the viewport solely from terminalState).
      this.writeEmitter.fire(
        `${ANSI.reset}${this.renderer.promptColor}${this.renderer.promptText}${ANSI.reset}\r\n`
      );
      this.lastWriteEndedWithNewline = true;
      this.renderer.renderedLineCount = 1;
      this.renderer.cursorRowFromTop = 0;
      this.pendingPromptToken = true;
      this.schedulePrompt();
      return;
    }

    const submitted = stripBracketedPasteMarkers(fullText).replace(/\r\n?/g, "\n");
    const cursor = stripBracketedPasteMarkers(fullText.slice(0, this.inputState.cursorPosition))
      .replace(/\r\n?/g, "\n").length;
    // Keep literal whitespace and the editing position. Apply Enter's newline
    // only if the snapshot has an incomplete tail; complete code stays intact.
    const slot = reserveRuntimeSubmission(this.runtimeHost(), submitted, {
      cursor, text: "\n" + indent,
    });
    if (this.promptVisible) {
      this.clearInputRender();
      this.promptVisible = false;
      this.lastWriteEndedWithNewline = true;
    }
    this.inputState.reset();
    this.historyBrowsing = false;
    this.historyCollapsed = true;
    this.savedHistoryInput = undefined;
    this.rHistory.resetIndex();
    this.lang.updateInput("");

    await this.enqueueRSubmission(submitted, false, slot);
  }

  private reverseSearch(): void {
    // Queue repeated Ctrl+R presses so asynchronous older-page requests
    // preserve the original newest-to-oldest search order.
    const previous = this.reverseSearchQueue ?? Promise.resolve();
    this.reverseSearchQueue = previous.then(async () => {
      if (this.mode !== "ready" || !this.promptReady) return;
      const prefix = this.inputState.currentLine.trim();
      const continuingSearch = this.historyBrowsing && this.historyCollapsed &&
        Boolean(this.lastSearchTerm);
      const term = continuingSearch ? this.lastSearchTerm : prefix;
      if (!term) return;
      if (!continuingSearch) this.rHistory.resetIndex();
      const inputAtSearch = this.inputState.text;
      const match = await this.rHistory.searchBackwardOnDemand(term);
      if (match !== null && this.mode === "ready" && this.promptReady &&
        this.inputState.text === inputAtSearch) {
        this.lastSearchTerm = term;
        this.applyHistorySearchResult(match);
      }
    }).catch(() => {});
  }

  public async clearCommandHistory(): Promise<void> {
    const confirmation = await vscode.window.showWarningMessage(
      "Delete all command history in this console's history scope?", { modal: true }, "Delete History"
    );
    if (confirmation === "Delete History") await this.rHistory.clearHistory();
  }

  public async showHistoryPicker(): Promise<void> {
    if (this.mode !== "ready" || !this.promptReady) {
      return;
    }
    type HistoryPickItem = vscode.QuickPickItem & {
      code: string;
      historyIndex: number;
      id?: string;
      order?: number;
    };
    const picker = vscode.window.createQuickPick<HistoryPickItem>();
    const resumeHistoryUpdates = this.rHistory.suspendUpdates();
    picker.title = historyPickerText.title;
    picker.placeholder = historyPickerText.placeholder;
    const preferenceKey = "historyPicker.collapseDuplicates";
    const state = this.historyStorage!.state;
    let collapseDuplicates = state.get<boolean>(preferenceKey, false);
    const initialToggle = getHistoryPickerTogglePresentation(collapseDuplicates);
    const collapseButton = {
      iconPath: new vscode.ThemeIcon(initialToggle.icon),
      tooltip: initialToggle.tooltip,
    };
    // Native QuickPick selection supplies the row checkboxes and Select All.
    // Only loaded rows can be selected; Delete All remains a separate command.
    picker.canSelectMany = true;
    const deleteButton = { iconPath: new vscode.ThemeIcon("trash"),
      tooltip: "Delete selected history entries" };
    const loadMoreButton = { iconPath: new vscode.ThemeIcon("arrow-down"),
      tooltip: "Load more history" };
    const itemKey = (item: HistoryPickItem): string =>
      item.id ?? String(item.historyIndex) + ":" + item.code;
    let disposed = false;
    let pageOffset = 0;
    let pageItems: HistoryPickItem[] = [];
    let hasMore = false;
    let generation = 0;
    let renderingItems = false;
    let loadingMore = false;
    let refreshing = false;
    picker.keepScrollPosition = true;
    const updateToolbar = (): void => {
      // A changing button is ambiguous without showing why it is present.
      // VS Code exposes active-row changes, not a scroll-to-bottom event.
      picker.buttons = [collapseButton, ...(hasMore ? [loadMoreButton] : []), deleteButton];
      picker.title = pageItems.length
        ? historyPickerText.title + ` — ${pageItems.length} history loaded`
        : historyPickerText.title;
      picker.placeholder = pageItems.length === 0 && !picker.value
        ? historyPickerText.emptyMessage : historyPickerText.placeholder;
    };
    const renderItems = (): void => {
      if (disposed) return;
      // Native selectedItems is the source of truth. Changing picker.items
      // inside onDidChangeSelection resets checkboxes in VS Code.
      // Capture selections only when paging/deletion actually changes the list.
      const selected = new Set(picker.selectedItems.map(itemKey));
      const activeId = picker.activeItems[0]?.id;
      renderingItems = true;
      try {
        picker.items = pageItems;
        picker.selectedItems = pageItems.filter((item) => selected.has(itemKey(item)));
        const active = pageItems.find((item) => item.id === activeId);
        if (active) picker.activeItems = [active];
      } finally {
        renderingItems = false;
      }
      updateToolbar();
    };
    const updateItems = async (append = false, retainPages = false): Promise<void> => {
      if (disposed || (append && (!hasMore || loadingMore || refreshing))) return;
      if (append) loadingMore = true;
      else refreshing = true;
      const currentGeneration = ++generation;
      picker.busy = true;
      const query = picker.value;
      const targetCount = retainPages ? Math.max(50, pageOffset) : 50;
      const start = append ? pageOffset : 0;
      const anchor = append ? pageItems.at(-1)?.id : undefined;
      const fetched: HistoryPickItem[] = [];
      let more = false;
      try {
        do {
          const page = await this.rHistory.getPage(query, collapseDuplicates,
            anchor ? 0 : start + fetched.length,
            Math.min(200, targetCount - fetched.length),
            fetched.at(-1)?.id ?? anchor,
            fetched.at(-1)?.historyIndex ?? (append ? pageItems.at(-1)?.historyIndex : undefined),
            fetched.at(-1)?.order ?? (append ? pageItems.at(-1)?.order : undefined));
          if (disposed || generation !== currentGeneration) return;
          fetched.push(...page.entries.map(({ code, historyIndex, id, order }) => ({
            label: code, code, historyIndex, id, order,
          })));
          more = page.hasMore;
          if (!page.entries.length) break;
        } while (more && fetched.length < targetCount);
        pageItems = append ? [...pageItems, ...fetched] : fetched;
        pageOffset = pageItems.length;
        hasMore = more;
        renderItems();
      } catch (error) {
        if (!disposed && generation === currentGeneration) {
          void vscode.window.showErrorMessage("Could not load R Console history: " +
            (error instanceof Error ? error.message : String(error)));
        }
      } finally {
        if (append) loadingMore = false;
        if (generation === currentGeneration) {
          refreshing = false;
          if (!disposed) picker.busy = false;
        }
      }
    };
    const loadMoreAtEnd = (activeItems: readonly HistoryPickItem[]): void => {
      if (disposed || renderingItems || refreshing || loadingMore || !hasMore ||
        pageItems.length === 0) return;
      const activeId = activeItems[0]?.id;
      if (!activeId) return;
      const index = pageItems.findIndex((item) => item.id === activeId);
      if (index >= pageItems.length - 2) void updateItems(true);
    };
    const deleteEntries = async (): Promise<void> => {
      const entries = [...picker.selectedItems];
      if (!entries.length) return;
      try {
        await this.rHistory.deleteEntries(entries, collapseDuplicates);
        if (!disposed) await updateItems(false, true);
      } catch (error) {
        void vscode.window.showErrorMessage(
          "Could not delete R Console history: " +
          (error instanceof Error ? error.message : String(error))
        );
      }
    };
    const setCollapseButton = (): void => {
      const toggle = getHistoryPickerTogglePresentation(collapseDuplicates);
      collapseButton.iconPath = new vscode.ThemeIcon(toggle.icon);
      collapseButton.tooltip = toggle.tooltip;
      updateToolbar();
    };
    updateToolbar();
    void updateItems();

    let selectedItems: HistoryPickItem[] = [];
    try {
      selectedItems = await new Promise<HistoryPickItem[]>((resolve) => {
        picker.onDidChangeValue(() => {
          // Search changes clear hidden selections.
          picker.selectedItems = [];
          void updateItems();
        });
        picker.onDidChangeActive(loadMoreAtEnd);
        picker.onDidTriggerButton(async (button) => {
          if (button === deleteButton) {
            await deleteEntries();
            return;
          }
          if (button === loadMoreButton) {
            await updateItems(true);
            return;
          }
          if (button !== collapseButton) return;
          collapseDuplicates = !collapseDuplicates;
          picker.selectedItems = [];
          setCollapseButton();
          await updateItems();
          try {
            await state.update(preferenceKey, collapseDuplicates);
          } catch {
            void vscode.window.showErrorMessage("Could not save the R Console history picker preference.");
          }
        });
        // The Quick Pick accept action restores checked entries; it does not
        // execute or delete them. VS Code exposes no separate Enter event.
        picker.onDidAccept(() => {
          const checked = [...picker.selectedItems];
          if (!checked.length) return;
          resolve(checked);
          picker.hide();
        });
        picker.onDidHide(() => resolve([]));
        picker.show();
      });
      if (!selectedItems.length || this.mode !== "ready" || !this.promptReady) return;
      // Selection order is arbitrary. Use durable chronology, not display order.
      selectedItems.sort((a, b) => (a.order ?? a.historyIndex) - (b.order ?? b.historyIndex));
      const singleEntry = selectedItems.length === 1;
      if (singleEntry && !await this.rHistory.selectPickerEntryOnDemand(selectedItems[0])) {
        // Do not substitute a different occurrence if the selected one vanished.
        return;
      }
      this.lastSearchTerm = "";
      const code = selectedItems.map((item) => item.code).join("\n");
      this.applyHistorySearchResult(code);
      if (!singleEntry) {
        // The combined, unsubmitted input has no historical occurrence.
        // Keep it collapsed so Up navigates history rather than its lines.
        // Down past the newest command restores this exact editable draft.
        this.rHistory.resetIndex();
        this.savedHistoryInput = { text: code, cursor: code.length };
      }
    } finally {
      disposed = true;
      generation++;
      picker.dispose();
      resumeHistoryUpdates();
    }
  }

  private applyHistorySearchResult(entry: string): void {
    if (!this.historyBrowsing && !this.savedHistoryInput) {
      this.savedHistoryInput = {
        text: this.inputState.text, cursor: this.inputState.cursorPosition,
      };
    }
    this.ensureReadyPromptVisibleForInput();
    this.clearInputRender();
    this.historyBrowsing = true;
    this.historyCollapsed = true;
    this.lang.updateInput("");
    this.inputState.applyHistoryEntry(entry);
    this.renderInput();
  }

  private navigateHistory(direction: number): void {
    if (this.historyNavigationLoading) {
      this.historyNavigationQueue.push(direction);
      return;
    }
    if (direction < 0 && !this.historyBrowsing && !this.savedHistoryInput) {
      this.savedHistoryInput = {
        text: this.inputState.text, cursor: this.inputState.cursorPosition,
      };
      this.rHistory.resetIndex();
    }
    const entry = this.rHistory.navigate(direction);
    if (entry === undefined) {
      if (direction > 0 && !this.historyBrowsing) return;
      const inputAtRequest = this.inputState.text;
      const load = direction < 0
        ? this.rHistory.loadOlderNavigation()
        : this.rHistory.loadNewerNavigation();
      this.historyNavigationLoading = true;
      void load.then((loaded) => {
        this.historyNavigationLoading = false;
        if (!loaded || this.mode !== "ready" || !this.promptReady ||
          this.inputState.text !== inputAtRequest) {
          this.historyNavigationQueue = [];
          if (!this.historyBrowsing) this.savedHistoryInput = undefined;
          return;
        }
        this.navigateHistory(direction);
        while (!this.historyNavigationLoading && this.historyNavigationQueue.length) {
          this.navigateHistory(this.historyNavigationQueue.shift()!);
        }
      }).catch(() => {
        this.historyNavigationLoading = false;
        this.historyNavigationQueue = [];
        if (!this.historyBrowsing) this.savedHistoryInput = undefined;
      });
      return;
    }
    if (entry === null) {
      this.lang.updateInput("");
      this.clearInputRender();
      this.historyBrowsing = false;
      this.historyCollapsed = true;
      const draft = this.savedHistoryInput;
      this.savedHistoryInput = undefined;
      this.inputState.reset();
      if (draft) {
        this.inputState.insertText(draft.text);
        this.inputState.cursorPosition = draft.cursor;
      }
      this.promptVisible = false;
      this.renderInput();
      this.promptVisible = true;
      return;
    }
    this.lang.updateInput("");
    this.historyBrowsing = true;
    this.historyCollapsed = true;
    this.clearInputRender();
    this.inputState.applyHistoryEntry(entry);
    this.renderInput();
  }

  private getInputSnapshot(): InputSnapshot {
    return {
      text: this.inputState.text,
      currentLine: this.inputState.currentLine,
      cursorCol: this.inputState.cursorCol,
      cursorRow: this.inputState.cursorRow,
      lines: [...this.inputState.lines],
      textBeforeCursor: this.inputState.textBeforeCursor,
    };
  }

  private inlineCompletionMode(): "inline" | "quickPick" {
    return vscode.workspace.getConfiguration("r.console").get<"inline" | "quickPick">("completionUI", "quickPick");
  }

  private setInlineMouseReporting(active: boolean): void {
    if (Boolean(this.inlineMouseReporting) === active) return;
    this.inlineMouseReporting = active;
    this.writeEmitter.fire(active ? "\x1b[?1006h\x1b[?1002h" : "\x1b[?1002l\x1b[?1006l");
  }

  private dismissInlineCompletion(redraw = true): void {
    if (this.inlineCompletionTimer) clearTimeout(this.inlineCompletionTimer);
    this.inlineCompletionTimer = undefined;
    const wasVisible = this.inlineCompletion.visible;
    this.inlineCompletion.clear();
    this.inlineCompletionExplicit = false;
    this.inlineBoxTop = undefined;
    this.inlinePressedChoice = undefined;
    this.inlineSuggestionRowCount = 0;
    this.setInlineMouseReporting(false);
    this.lang.cancelCompletion();
    if (wasVisible && redraw && this.mode === "ready") this.renderInput();
  }

  // Resolve the same static/runtime context for scheduling, caching and
  // presenting asynchronous inline suggestions. Re-parsing only with the
  // strict runtime grammar would discard prefixes on executable receivers.
  private inlineCompletionContext(input: InputSnapshot): ReturnType<typeof getCompletionContext> {
    const staticEnabled = vscode.workspace.getConfiguration("r.console")
      .get<boolean>("completion.staticAnalysis", false);
    return (staticEnabled ? getStaticCompletionContext : getCompletionContext)(
      input.currentLine, input.cursorCol, input.textBeforeCursor,
      input.text.slice(input.textBeforeCursor.length));
  }

  private scheduleInlineCompletion(): void {
    if (!this.inlineCompletion) return;
    // An empty command must close the panel and cancel pending async completions.
    if (this.inputState.text.trim().length === 0) {
      this.dismissInlineCompletion(false);
      return;
    }
    if (this.inlineCompletionMode() !== "inline") return;
    const settings = vscode.workspace.getConfiguration("r.console");
    const typing = settings.get<string>("inlineCompletion.trigger", "tab") === "typing";
    if (!this.inlineCompletion.visible && !typing) {
      // Editing ends an empty Tab request, including its snapshot subscription.
      this.dismissInlineCompletion(false);
      return;
    }
    const input = this.getInputSnapshot();
    const staticEnabled = settings.get<boolean>("completion.staticAnalysis", false);
    const context = this.inlineCompletionContext(input);
    noteConsoleCompletionContext(completionDecisionContext(input.textBeforeCursor, context),
      this.lang.completionDiagnosticsScope);
    this.inlineCompletion.setQuery(context?.prefix ?? "");
    const configuredMinimum = settings.get<number>("inlineCompletion.minCharacters", 3);
    const minimum = Number.isInteger(configuredMinimum) && configuredMinimum >= 1 ? configuredMinimum : 3;
    if (context?.rejectionReason && !staticEnabled) {
      logConsoleCompletionDecision({ kind: "Rejected", reason: context.rejectionReason },
        completionDecisionContext(input.textBeforeCursor, context), this.lang.completionDiagnosticsScope);
    }
    if (context?.rejectionReason || context?.suppressAutomatic || (typing && !this.inlineCompletionExplicit &&
        (!context || ((context.kind === "default" || context.kind === "argument") &&
          !context.autoTrigger && [...context.prefix].length < minimum)))) {
      this.dismissInlineCompletion(false);
      return;
    }
    const refined = this.lang.refineInlineCompletion(input, context);
    if (refined) {
      this.inlineCompletion.set(refined, this.inlineCompletion.token, context?.prefix ?? "");
      // A complete member list can be filtered locally as the user types.
      // Refreshing it for each prefix can replace valid results with a transient
      // empty LSP response and close the popup below the top-level threshold.
      if (context?.kind === "member" && context.prefix &&
          this.lang.hasCompleteInlineMemberCache()) {
        if (this.inlineCompletionTimer) clearTimeout(this.inlineCompletionTimer);
        this.inlineCompletionTimer = undefined;
        return;
      }
    }
    if (this.inlineCompletionTimer) clearTimeout(this.inlineCompletionTimer);
    this.inlineCompletionTimer = setTimeout(() => {
      this.inlineCompletionTimer = undefined;
      this.requestInlineCompletion(false);
    }, 150);
  }

  private requestInlineCompletion(force: boolean): void {
    if (this.mode !== "ready" || !this.promptReady || this.inlineCompletionMode() !== "inline") return;
    if (this.inlineCompletionTimer) clearTimeout(this.inlineCompletionTimer);
    this.inlineCompletionTimer = undefined;
    if (this.inputState.text.trim().length === 0) {
      this.dismissInlineCompletion();
      return;
    }
    if (force) this.inlineCompletionExplicit = true;
    // Keep the existing panel visible while new results are collected.
    const token = this.inlineCompletion.invalidate();
    void this.lang.handleAutocomplete({
      input: this.getInputSnapshot(),
      getCurrentInput: () => this.getInputSnapshot(),
      getWorkspaceData: () => getCachedRuntimeWorkspaceData(this.runtimeHost()),
      force,
      applyCompletion: selection => this.applyCompletion(selection),
      refreshInline: () => this.requestInlineCompletion(false),
      onInlineEntries: items => {
        if (this.mode !== "ready" || this.inlineCompletionMode() !== "inline" ||
            token !== this.inlineCompletion.token) return;
        const input = this.getInputSnapshot();
        const context = this.inlineCompletionContext(input);
        if (!this.inlineCompletion.set(items, token, context?.prefix ?? "")) return;
        this.renderInput();
      },
    });
  }

  private async handleAutocomplete(force = false): Promise<void> {
    if (this.inlineCompletionMode() === "inline") return;
    await this.lang.handleAutocomplete({
      input: this.getInputSnapshot(),
      getCurrentInput: () => this.getInputSnapshot(),
      getWorkspaceData: () => getCachedRuntimeWorkspaceData(this.runtimeHost()),
      force,
      applyCompletion: (selection) => {
        this.applyCompletion(selection);
      },
    });
  }

  private applyCompletion(selection: CompletionPickItem): void {
    const selectionStart = this.inputState.translateRowColToIndex(
      this.inputState.cursorRow, selection.replaceStart
    );
    const input = this.inputState.text;
    const cursor = this.inputState.cursorPosition;
    const before = input.slice(0, selectionStart);
    const replacementEnd = selection.replaceEnd === undefined ? cursor :
      cursor + selection.replaceEnd - this.inputState.cursorCol;
    const after = input.slice(replacementEnd);
    const cursorInsideEmptyCall = selection.isCallable === true && selection.insertText.endsWith("()");
    let entersCall = cursorInsideEmptyCall;
    let insertText = selection.insertText;
    let nextInput = before + insertText + after;
    let nextCursor = selectionStart + insertText.length - Number(cursorInsideEmptyCall);
    // Most acceptances have no existing call. Only parse when the suffix can
    // contain one, and inspect the completed name so empty prefixes work too.
    if (selection.isCallable === true && after.includes("(")) {
      const callable = cursorInsideEmptyCall ? insertText.slice(0, -2) : insertText;
      const candidate = before + callable + after;
      const opening = isCallableName(callable)
        ? getCallOpenings(candidate).get(selectionStart + callable.length) : undefined;
      if (opening !== undefined) {
        insertText = callable;
        nextInput = candidate;
        nextCursor = opening + 1;
        entersCall = true;
      }
    }
    this.inputState.text = nextInput;
    this.lang.recordCompletion(nextInput, selectionStart, { ...selection, insertText });
    this.inputState.cursorPosition = nextCursor;
    this.inputState.preferredColumn = null;
    if (selection.source === "lsp" && insertText.endsWith("::") && this.inlineCompletionMode() === "inline" &&
        this.inlineCompletionContext(this.getInputSnapshot())?.kind === "package") {
      // Continue the inline selection even when Tab opened the panel.
      this.requestInlineCompletion(true);
    } else if (entersCall || / =\s*$/.test(selection.insertText)) {
      this.inlineCompletionExplicit = true;
      this.scheduleInlineCompletion();
    }
    this.renderInput();
  }

  private onSessionDataChanged(data: WorkspaceData | undefined): void {
    if (!this.lang.updateSessionData(data)) {
      return;
    }
    void this.lang.refreshCompletionContextDocument(this.inputState.text);
    this.refreshSyntax();
  }

  private startR(): void {
    void startRuntime(this.runtimeHost());
  }

  finishActiveSubmission(): void {
    finishRuntimeSubmission(this.runtimeHost());
  }

  setVscodeRSessionActive(active: boolean, terminal?: vscode.Terminal): void {
    setRuntimeVscodeRSessionActive(this.runtimeHost(), active, terminal);
  }

  private async enqueueRSubmission(
    code: string,
    skipSplit: boolean = false,
    slot?: Submission
  ): Promise<string[]> {
    return await enqueueRuntimeSubmission(this.runtimeHost(), code, skipSplit, slot,
      (block) => this.recordSubmissionHistory([block]));
  }

  private recordSubmissionHistory(blocks: string[]): void {
    for (const block of blocks) {
      if (block.trim()) {
        this.rHistory.push(block);
      }
    }
  }

  private cancelPendingSubmissions(): void {
    this.submissionGeneration++;
    this.submissionQueue = [];
    this.programmaticSubmissionQueue = Promise.resolve();
    this.pendingProgrammaticInput = "";
    this.clearPendingInputFlushTimer();
    this.clearPendingConsoleInput();
    wakeRuntimeParser(this.runtimeHost());
  }

  private startNextSubmission(): void {
    startNextRuntimeSubmission(this.runtimeHost());
  }

  private sendReadlineReply(text: string): void {
    sendRuntimeReply(this.runtimeHost(), text);
  }

  private interruptR(): void {
    interruptRuntime(this.runtimeHost());
  }

  private ensureReadyPromptVisibleForInput(): void {
    if (this.promptVisible) {
      return;
    }
    this.clearPromptRenderTimer();
    this.showPrompt();
  }

  private ensureReplyPromptVisibleForInput(): void {
    if (this.promptVisible) {
      return;
    }
    this.clearReplyPromptRenderTimer();
    this.showReplyPrompt();
  }

  private schedulePrompt(): void {
    this.clearPromptRenderTimer();
    if (!this.pendingPromptToken || !this.promptReady) {
      return;
    }
    if (this.mode !== "ready") {
      return;
    }
    const delay = this.getPromptRenderDelay();
    if (delay <= 0) {
      this.showPrompt();
      return;
    }

    this.promptRenderTimer = setTimeout(() => {
      this.promptRenderTimer = null;
      if (!this.pendingPromptToken || !this.promptReady) {
        return;
      }
      if (this.mode !== "ready") {
        return;
      }
      this.showPrompt();
    }, delay);
  }

  private clearPromptRenderTimer(): void {
    if (!this.promptRenderTimer) {
      return;
    }
    clearTimeout(this.promptRenderTimer);
    this.promptRenderTimer = null;
  }

  scheduleReplyPrompt(): void {
    this.clearReplyPromptRenderTimer();
    if (this.mode !== "reply") {
      return;
    }

    const delay = this.getReplyPromptRenderDelay();
    if (delay <= 0) {
      this.showReplyPrompt();
      return;
    }

    this.replyPromptRenderTimer = setTimeout(() => {
      this.replyPromptRenderTimer = null;
      if (this.mode !== "reply") {
        return;
      }
      this.showReplyPrompt();
    }, delay);
  }

  private clearReplyPromptRenderTimer(): void {
    if (!this.replyPromptRenderTimer) {
      return;
    }
    clearTimeout(this.replyPromptRenderTimer);
    this.replyPromptRenderTimer = null;
  }

  private getPromptRenderDelay(): number {
    return getViewPromptRenderDelay(this.pendingInitialPromptGap, this.lastOutputAt);
  }

  private getInputRenderMetrics(): {
    columns: number;
    promptLen: number;
    continuationPromptLen: number;
  } {
    return {
      columns: this.dimensions.columns,
      promptLen: this.renderer.promptLen,
      continuationPromptLen: getContinuationPromptLength(
        this.renderer.continuationPromptText
      ),
    };
  }

  private getReplyPromptRenderDelay(): number {
    return getViewReplyPromptRenderDelay(this.lastOutputAt);
  }

  recordOutputActivity(): void {
    this.lastOutputAt = Date.now();
  }

  private configureRendererPrompt(): void {
    configureMainPrompt(this.renderer);
  }

  private restoreTerminalState(): void {
    const replay = this.buildTerminalReplay();
    if (replay.lines.length === 0) {
      return;
    }

    this.withTerminalStateCaptureSuppressed(() => {
      replay.lines.forEach((line, index) => {
        this.writeEmitter.fire(this.trimReplayLineRight(line));
        if (index < replay.lines.length - 1) {
          this.writeEmitter.fire("\r\n");
        }
      });

      const deltaUp = replay.finalRow - replay.cursorRow;
      if (deltaUp > 0) {
        this.writeEmitter.fire(`\x1b[${deltaUp}A`);
      }
      this.writeEmitter.fire(`\r\x1b[${replay.cursorCol + 1}G`);
    });
  }

  private buildTerminalReplay(): {
    lines: string[];
    finalRow: number;
    cursorRow: number;
    cursorCol: number;
  } {
    const buffer = this.terminalState.buffer.active;
    const rawRows = Array.from({ length: buffer.length }, (_, index) =>
      this.serializeReplayRow(buffer.getLine(index))
    );
    const cursorAbsoluteRow = buffer.baseY + buffer.cursorY;
    const baselineRow = Math.max(0, Math.min(this.replayStartAbsoluteRow, rawRows.length));
    const firstContentOffset = rawRows
      .slice(baselineRow)
      .findIndex((row) => row.plainText.trimEnd().length > 0);
    const firstContentRow =
      firstContentOffset === -1 ? -1 : baselineRow + firstContentOffset;
    let lastContentRow = -1;
    for (let index = rawRows.length - 1; index >= baselineRow; index -= 1) {
      if (rawRows[index]?.plainText.trimEnd().length) {
        lastContentRow = index;
        break;
      }
    }
    const rowStart = Math.max(
      baselineRow,
      firstContentRow === -1 ? cursorAbsoluteRow : Math.min(firstContentRow, cursorAbsoluteRow)
    );
    const rowEnd = Math.max(lastContentRow, cursorAbsoluteRow);

    if (rowEnd < rowStart) {
      return { lines: [], finalRow: 0, cursorRow: 0, cursorCol: 0 };
    }

    const rows = rawRows.slice(rowStart, rowEnd + 1);
    const adjustedCursorRow = cursorAbsoluteRow - rowStart;
    const lines: Array<{ plainText: string; styledText: string }> = [];
    const rowOffsets: Array<{ lineIndex: number; offset: number }> = [];

    rows.forEach((row, index) => {
      if (index === 0 || !row.wrapped || lines.length === 0) {
        lines.push({
          plainText: row.plainText,
          styledText: row.styledText,
        });
        rowOffsets[index] = { lineIndex: lines.length - 1, offset: 0 };
        return;
      }

      const offset = lines[lines.length - 1]?.plainText.length ?? 0;
      lines[lines.length - 1] = {
        plainText: `${lines[lines.length - 1]?.plainText ?? ""}${row.plainText}`,
        styledText: `${lines[lines.length - 1]?.styledText ?? ""}${row.styledText}`,
      };
      rowOffsets[index] = { lineIndex: lines.length - 1, offset };
    });

    const cursorOffset = rowOffsets[adjustedCursorRow] ?? {
      lineIndex: Math.max(0, lines.length - 1),
      offset: 0,
    };
    const absoluteCursorCol = cursorOffset.offset + buffer.cursorX;
    const safeColumns = Math.max(1, this.dimensions.columns || 80);
    const wrapRows = lines.map((line) => Math.max(1, Math.ceil(line.plainText.length / safeColumns)));
    const finalRow = wrapRows.reduce((sum, count) => sum + count, 0) - 1;
    const cursorRow =
      wrapRows.slice(0, cursorOffset.lineIndex).reduce((sum, count) => sum + count, 0) +
      Math.floor(absoluteCursorCol / safeColumns);

    return {
      lines: lines.map((line) => this.trimReplayLineRight(line.styledText)),
      finalRow,
      cursorRow,
      cursorCol: absoluteCursorCol % safeColumns,
    };
  }

  private serializeReplayRow(line: IBufferLine | undefined): SerializedReplayRow {
    if (!line) {
      return {
        plainText: "",
        styledText: "",
        wrapped: false,
      };
    }

    let plainText = "";
    let styledText = "";
    let activeStyleKey = this.serializeCellStyleKey(this.getDefaultSerializedCellStyle());
    const defaultStyleKey = activeStyleKey;
    const length = line.length;

    for (let index = 0; index < length; index += 1) {
      const cell = line.getCell(index);
      if (!cell) {
        continue;
      }

      const width = cell.getWidth();
      if (width === 0) {
        continue;
      }

      const chars = cell.getChars();
      const text = chars.length > 0 ? chars : " ";
      plainText += text;

      const style = this.serializeCellStyle(cell);
      const styleKey = this.serializeCellStyleKey(style);
      if (styleKey !== activeStyleKey) {
        styledText += this.buildAnsiForSerializedCellStyle(style);
        activeStyleKey = styleKey;
      }
      styledText += text;
    }

    if (activeStyleKey !== defaultStyleKey) {
      styledText += ANSI.reset;
    }

    return {
      plainText,
      styledText,
      wrapped: line.isWrapped,
    };
  }

  private trimReplayLineRight(line: string): string {
    let body = line;
    let suffix = "";

    while (true) {
      const match = body.match(/(?:\x1b\[[0-9;]*m)+$/);
      if (!match) {
        break;
      }
      suffix = `${match[0]}${suffix}`;
      body = body.slice(0, -match[0].length);
    }

    return `${body.replace(/[ \t]+$/, "")}${suffix}`;
  }

  private serializeCellStyle(cell: IBufferCell): SerializedCellStyle {
    return {
      fgMode: cell.isFgRGB() ? "rgb" : cell.isFgPalette() ? "palette" : "default",
      fg: cell.getFgColor(),
      bgMode: cell.isBgRGB() ? "rgb" : cell.isBgPalette() ? "palette" : "default",
      bg: cell.getBgColor(),
      bold: cell.isBold() !== 0,
      italic: cell.isItalic() !== 0,
      dim: cell.isDim() !== 0,
      underline: cell.isUnderline() !== 0,
      blink: cell.isBlink() !== 0,
      inverse: cell.isInverse() !== 0,
      invisible: cell.isInvisible() !== 0,
      strikethrough: cell.isStrikethrough() !== 0,
      overline: cell.isOverline() !== 0,
    };
  }

  private getDefaultSerializedCellStyle(): SerializedCellStyle {
    return {
      fgMode: "default",
      fg: -1,
      bgMode: "default",
      bg: -1,
      bold: false,
      italic: false,
      dim: false,
      underline: false,
      blink: false,
      inverse: false,
      invisible: false,
      strikethrough: false,
      overline: false,
    };
  }

  private serializeCellStyleKey(style: SerializedCellStyle): string {
    return [
      style.fgMode,
      style.fg,
      style.bgMode,
      style.bg,
      Number(style.bold),
      Number(style.italic),
      Number(style.dim),
      Number(style.underline),
      Number(style.blink),
      Number(style.inverse),
      Number(style.invisible),
      Number(style.strikethrough),
      Number(style.overline),
    ].join("|");
  }

  private buildAnsiForSerializedCellStyle(style: SerializedCellStyle): string {
    const codes = ["0"];

    if (style.bold) {
      codes.push("1");
    }
    if (style.dim) {
      codes.push("2");
    }
    if (style.italic) {
      codes.push("3");
    }
    if (style.underline) {
      codes.push("4");
    }
    if (style.blink) {
      codes.push("5");
    }
    if (style.inverse) {
      codes.push("7");
    }
    if (style.invisible) {
      codes.push("8");
    }
    if (style.strikethrough) {
      codes.push("9");
    }
    if (style.overline) {
      codes.push("53");
    }

    this.appendColorCodes(codes, style.fgMode, style.fg, false);
    this.appendColorCodes(codes, style.bgMode, style.bg, true);

    return `\x1b[${codes.join(";")}m`;
  }

  private appendColorCodes(
    codes: string[],
    mode: SerializedCellStyle["fgMode"],
    color: number,
    background: boolean
  ): void {
    const prefix = background ? "48" : "38";
    if (mode === "palette") {
      codes.push(prefix, "5", String(Math.max(0, color)));
      return;
    }
    if (mode === "rgb") {
      const red = (color >> 16) & 0xff;
      const green = (color >> 8) & 0xff;
      const blue = color & 0xff;
      codes.push(prefix, "2", String(red), String(green), String(blue));
    }
  }

  private showPrompt(): void {
    this.clearPromptRenderTimer();
    if (
      this.promptVisible ||
      !this.promptReady ||
      this.mode !== "ready"
    ) {
      return;
    }

    this.configureRendererPrompt();

    if (this.pendingInitialPromptGap) {
      if (this.hasReceivedOutput) {
        // Keep a single visual separator between startup banner and first prompt.
        this.writeEmitter.fire("\r\n");
      }
      this.lastWriteEndedWithNewline = true;
      this.pendingInitialPromptGap = false;
    } else if (!this.lastWriteEndedWithNewline) {
      this.writeEmitter.fire("\r\n");
      this.lastWriteEndedWithNewline = true;
    }

    this.renderInput();
    this.promptVisible = true;
    this.pendingPromptToken = false;
  }

  private showReplyPrompt(): void {
    this.clearPromptRenderTimer();
    if (this.mode !== "reply" || this.promptVisible) {
      return;
    }

    this.renderer.setPrompt(this.replyPromptText, ANSI.brightGreen);
    this.renderer.clearContinuationPrompt();

    if (!this.lastWriteEndedWithNewline && !this.pendingInitialPromptGap) {
      this.writeEmitter.fire("\r\n");
      this.lastWriteEndedWithNewline = true;
    }

    this.renderInput();
    this.promptVisible = true;
  }

  private clearInputRender(): void {
    this.clearInlineOverlay();
    this.dismissInlineCompletion(false);
    this.withTerminalStateCaptureSuppressed(() => {
      clearViewInputRender(
        (text) => {
          this.writeEmitter.fire(text);
        },
        this.renderer
      );
    });
  }

  private overlayFits(start: number, draftRows: number): boolean {
    return start < draftRows && draftRows <= this.dimensions.rows && start + 4 <= this.dimensions.rows;
  }

  private inlineCaret(plan: InputRenderPlan) {
    return getWrappedLineLayout(plan.lines[plan.cursorRow] ?? "", this.dimensions.columns,
      this.inlinePromptLength(plan), this.renderer.displayWidth, plan.cursorCol);
  }

  private canOverlayDraft(plan: InputRenderPlan): boolean {
    // A window may end at the caret even when the full input continues.
    // Check the same geometry before drawing so fallback paints only once.
    const preceding = getRenderedRowCount(plan.lines.slice(0, plan.cursorRow), this.dimensions.columns,
      this.renderer.promptLen, getContinuationPromptLength(this.renderer.continuationPromptText),
      this.renderer.displayWidth);
    return this.overlayFits(preceding + this.inlineCaret(plan).cursorRow + 1, plan.renderedRowCount);
  }

  private rememberDisplayedDraft(plan: InputRenderPlan, availableRows?: number): void {
    this.inlineOverlay = undefined;
    const start = this.renderer.cursorRowFromTop + 1;
    const below = this.dimensions.rows - start;
    if (this.mode !== "ready" || !this.overlayFits(start, this.renderer.renderedLineCount)) return;
    this.inlineOverlay = new InlineOverlay(
      this.inputState.text, this.inputState.cursorPosition, this.inlineAnchor(plan),
      availableRows ?? Math.min(this.dimensions.rows - 2, Math.max(4, below - 1)),
      this.renderer.renderedLineCount - start, this.inlineCaret(plan).cursorColumn
    );
  }

  private inlinePromptLength(plan: InputRenderPlan): number {
    return plan.promptKinds[plan.cursorRow] === "main"
      ? this.renderer.promptLen
      : (this.renderer.continuationPromptText?.length ?? 2);
  }

  private inlineAnchor(plan: InputRenderPlan): number {
    return Math.max(1, getWrappedLineLayout(
      plan.lines[plan.cursorRow]?.slice(0, plan.cursorCol) ?? "", this.dimensions.columns,
      this.inlinePromptLength(plan), this.renderer.displayWidth).endColumn);
  }

  private hasStableRowCount(plan: InputRenderPlan): boolean {
    // A tab stop or a wider Unicode version in the host can wrap a line
    // earlier than the replay terminal predicts. Keep the usual windowed
    // rendering if the overlay's row positions would be uncertain.
    return getRenderedRowCount(plan.lines, this.dimensions.columns, this.renderer.promptLen,
      getContinuationPromptLength(this.renderer.continuationPromptText),
      char => char === "\t" ? 8 : char > "\x7f" ? 2 : 1) <= plan.renderedRowCount;
  }

  private clearInlineOverlay(): void {
    const erase = this.inlineOverlay?.clear();
    this.inlineOverlay = undefined;
    if (erase) this.withTerminalStateCaptureSuppressed(() => this.writeEmitter.fire(erase));
  }

  private drawInlineOverlay(lines: string[]): boolean {
    const overlay = this.inlineOverlay;
    if (!overlay) return false;
    this.setInlineMouseReporting(true);
    if (this.inlineSuggestionRowCount !== lines.length) this.inlineBoxTop = undefined;
    this.inlineSuggestionRowCount = lines.length;
    this.withTerminalStateCaptureSuppressed(() => {
      this.writeEmitter.fire(overlay.paint(lines, this.terminalState?.modes.wraparoundMode ?? true));
      this.writeEmitter.fire("\x1b[6n");
    });
    return true;
  }

  private renderInput(resized = false): void {
    const columns = Math.max(1, this.dimensions.columns);
    const isLight = vscode.window.activeColorTheme?.kind === vscode.ColorThemeKind?.Light;
    const overrides = vscode.workspace.getConfiguration("workbench")
      .get<Record<string, unknown>>("colorCustomizations", {});
    const colors = resolveInlineCompletionColors(isLight, overrides);
    const showing = this.mode === "ready" && this.inlineCompletion.visible;
    let plan: InputRenderPlan | undefined;
    const edited = showing && this.inlineOverlay && (this.inlineOverlay.text !== this.inputState.text ||
      this.inlineOverlay.cursor !== this.inputState.cursorPosition);
    if (edited || (resized && showing && !this.inputState.isAtEnd)) {
      // Lay out the draft just as we would with the menu closed. Reserving
      // rows for the panel first can hide input that fits beside it.
      this.clearInlineOverlay();
      this.lang.updateInput(this.inputState.text);
      plan = this.buildCurrentInputRenderPlan();
      if (this.canOverlayDraft(plan) && (!resized || this.hasStableRowCount(plan))) {
        this.redrawDraft(plan);
      }
    }
    // The draft already on screen needs no layout or redraw for menu actions.
    const draft = this.inlineOverlay;
    if (showing && draft) {
      const lines = this.inlineCompletion.lines(columns, draft.availableRows, draft.anchor, colors);
      if (lines.length > 0) {
        if (!plan && lines.length < this.inlineSuggestionRowCount) {
          // A shorter menu uncovers part of the original draft.
          this.clearInlineOverlay();
          this.redrawDraft(this.buildCurrentInputRenderPlan());
        }
        if (this.drawInlineOverlay(lines)) return;
      }
    }
    this.clearInlineOverlay();
    if (!plan) {
      this.lang.updateInput(this.inputState.text);
      plan = this.buildCurrentInputRenderPlan();
    }
    const anchorColumn = this.inlineAnchor(plan);
    // Keep the active input's physical rows visible when possible by
    // reducing the completion height before resorting to windowing.
    const availableRows = Math.min(this.dimensions.rows - 2, Math.max(5,
      this.dimensions.rows - plan.renderedRowCount - 1));
    let suggestions = this.mode === "ready" ? this.inlineCompletion.lines(
      columns, availableRows, anchorColumn,
      colors
    ) : [];
    if (plan.renderedRowCount + suggestions.length >= this.dimensions.rows && suggestions.length > 0) {
      plan = this.buildCurrentInputRenderPlan(suggestions.length);
      const windowAnchorColumn = this.inlineAnchor(plan);
      if (windowAnchorColumn !== anchorColumn) {
        suggestions = this.inlineCompletion.lines(columns, availableRows, windowAnchorColumn, colors);
      }
    }
    if (this.inlineCompletion.visible && suggestions.length === 0) {
      this.dismissInlineCompletion(false);
    }
    // The windowed fallback can still share rows with the panel once
    // the input renderer has selected a window that fits.
    if (resized && suggestions.length && !this.inputState.isAtEnd &&
        plan.renderedRowCount + suggestions.length <= this.dimensions.rows && this.canOverlayDraft(plan)) {
      this.redrawDraft(plan, [], availableRows);
      if (this.drawInlineOverlay(suggestions)) return;
    }
    this.setInlineMouseReporting(suggestions.length > 0);
    const previousRows = this.inlineSuggestionRowCount;
    this.inlineSuggestionRowCount = suggestions.length;
    if (previousRows !== suggestions.length) this.inlineBoxTop = undefined;
    this.redrawDraft(plan, suggestions);
  }

  private redrawDraft(plan: InputRenderPlan, suggestions: string[] = [], availableRows?: number): void {
    this.withTerminalStateCaptureSuppressed(() => {
      renderViewInput({
        syntax: this.syntax,
        renderer: this.renderer,
        inputState: this.inputState,
        dimensions: this.dimensions,
        historyBrowsing: this.historyBrowsing,
        historyCollapsed: this.historyCollapsed,
        suggestions,
        plan,
      });
      if (suggestions.length > 0) this.writeEmitter.fire("\x1b[6n");
      else this.rememberDisplayedDraft(plan, availableRows);
    });
  }

  private buildCurrentInputRenderPlan(reservedRows = 0): InputRenderPlan {
    this.syntax.setSource(this.inputState.lines);
    return buildInputRenderPlan({
      renderer: this.renderer,
      inputState: this.inputState,
      dimensions: { columns: this.dimensions.columns, rows: this.dimensions.rows - reservedRows },
      historyBrowsing: this.historyBrowsing,
      historyCollapsed: this.historyCollapsed,
    });
  }

  private renderInputFresh(plan: InputRenderPlan): void {
    this.withTerminalStateCaptureSuppressed(() => {
      this.renderer.renderFreshWithCursor(
        plan.lines,
        plan.cursorRow,
        plan.cursorCol,
        this.dimensions.columns,
        plan.sourceLineMap,
        plan.promptKinds
      );
      this.rememberDisplayedDraft(plan);
    });
  }

  private repaintAfterResize(restorePrompt: boolean): void {
    this.withTerminalStateCaptureSuppressed(() => {
      // Home first, then erase viewport AND scrollback. The \x1b[3J is critical:
      // \x1b[2J alone scrolls visible content into scrollback in xterm.js, causing
      // ghost prompt copies to accumulate and re-enter the viewport on reflow.
      this.writeEmitter.fire("\x1b[H\x1b[2J\x1b[3J");

      // Use the full-buffer replay which joins wrapped rows back into logical
      // lines. xterm will re-wrap them naturally at the new column width.
      const replay = this.buildTerminalReplay();
      replay.lines.forEach((line, index) => {
        if (index > 0) {
          this.writeEmitter.fire("\r\n");
        }
        this.writeEmitter.fire(line);
      });
      // No trailing \r\n here: showPrompt() always fires \r\n before calling
      // the suppressed renderInput(), so the headless terminal's cursor row is
      // a blank line that is already the last entry in replay.lines. Writing
      // on that row (renderFreshWithCursor starts with \r) places the prompt
      // exactly where it belongs. An extra \r\n would push one row too far,
      // producing a visible blank line between the last history entry and the
      // fresh prompt.

      if (restorePrompt) {
        this.renderer.renderedLineCount = 1;
        this.renderer.cursorRowFromTop = 0;
        if (this.inlineCompletion.visible) {
          this.renderInput(true);
        } else {
          this.renderInputFresh(this.buildCurrentInputRenderPlan());
        }
        this.promptVisible = true;
      }
    });
  }

  private refreshSyntax(): void {
    this.syntax.setSource(this.inputState.lines);
  }

  private clearPendingInputFlushTimer(): void {
    if (this.pendingInputFlushTimer) {
      clearTimeout(this.pendingInputFlushTimer);
      this.pendingInputFlushTimer = null;
    }
  }

  private closeOnEmptyInput(): void {
    if (!this.inBracketPaste && !this.pendingProgrammaticInput && this.inputState.text.length === 0) {
      void this.confirmAndClose();
    }
  }

  private async confirmAndClose(): Promise<void> {
    const result = await vscode.window.showWarningMessage(
      "Are you sure you want to close the R console?",
      { modal: true },
      "Yes",
      "No"
    );
    if (result !== "Yes") {
      return;
    }
    this.writeEmitter.fire("\r\n");
    try {
      if (this.requestPermanentClose) await this.requestPermanentClose();
      else {
        await this.forceClose();
        this.closeEmitter.fire(0);
      }
    } catch (error) {
      void vscode.window.showErrorMessage(`Could not close R Console: ${String(error)}. Its session record has been kept.`);
    }
  }

  private releaseExtensionResources(): Promise<void> {
    if (this.extensionResourcesDisposePromise) {
      return this.extensionResourcesDisposePromise;
    }
    this.attachment?.cancel();
    if (this.mode === "starting" && !this.rProcess && !this.restoringPersistentSession) {
      closeRuntimeVscodeRIntegration(this.runtimeHost());
    }
    this.cancelPendingSubmissions();
    for (const subscription of this.inlineThemeDisposables.splice(0)) subscription.dispose();
    clearTimeout(this.inlineCompletionTimer);
    this.inlineCompletionTimer = undefined;
    this.rHistory.dispose();
    disposeRuntimeVscodeRIntegrationUi(this.runtimeHost());
    this.syntax.dispose();
    this.clearPendingInputFlushTimer();
    this.pendingProgrammaticInput = "";
    this.clearPendingConsoleInput();
    this.clearPromptRenderTimer();
    this.clearReplyPromptRenderTimer();
    this.extensionResourcesDisposePromise = this.lang.dispose();
    return this.extensionResourcesDisposePromise;
  }

  private permanentClose: Promise<void> | undefined;
  requestPermanentClose?: () => Promise<void>;

  forceClose(selection?: WindowsRuntimeSelection): Promise<void> {
    if (this.permanentClose) return this.permanentClose;
    const ownsClose = !!this.attachment && !this.attachment.closing;
    if (ownsClose) this.attachment.beginClose();
    const closing = this.forceCloseInternal(selection).finally(() => {
      if (ownsClose) this.attachment.endClose(this.isRunning());
    });
    this.permanentClose = closing;
    void closing.catch(() => {
      if (this.permanentClose === closing) this.permanentClose = undefined;
    });
    return closing;
  }

  private async forceCloseInternal(selection?: WindowsRuntimeSelection): Promise<void> {
    this.cancelPendingSubmissions();
    if (this.rProcess) {
      if (!this.runtimeBackend) throw new Error("Runtime connection unavailable.");
      await this.runtimeBackend.closeAndWait(this.rProcess, selection);
      closeRuntimeVscodeRIntegration(this.runtimeHost());
      this.rProcess = null;
    }
    const cleanup = this.releaseExtensionResources();

    this.backendChildPid = undefined;
    this.sessionHostConnected = false;
    this.mode = "closed";
    this.replyPromptText = "";
    this.notifyDisplayPidChanged();
    this.terminalState.dispose();
    return cleanup;
  }

  detachPersistentSession(): PersistedRTerminalState | "pending" | undefined {
    const runtimeBackend = this.runtimeBackend;
    const runtimeSession = this.rProcess;
    if (!runtimeBackend || !runtimeSession) {
      return undefined;
    }

    // A pending restoration already has a saved identity and replay. It can
    // detach even before the new socket supplies live reconnect metadata.
    const pending = this.attachment?.runtimeReady === false;
    const pendingRestore = pending && this.restoringPersistentSession;
    const metadata = pendingRestore ? undefined : this.getPersistentSessionMetadata();
    if (!pendingRestore && !metadata) return undefined;
    this.cancelPendingSubmissions();
    this.inputState.reset();
    this.pasteBuffer = "";
    this.inBracketPaste = false;
    this.savedHistoryInput = undefined;
    const state = pending ? "pending" : this.exportPersistentState(metadata);
    if (!state) {
      return undefined;
    }

    runtimeBackend.detach(runtimeSession);
    this.attachment?.cancel();
    this.rProcess = null;
    this.backendChildPid = undefined;
    this.sessionHostConnected = false;
    this.mode = "closed";
    this.terminalState.dispose();
    return state;
  }

  reattachToNewTerminal(terminalName?: string): void {
    this.clearPromptRenderTimer();
    this.clearReplyPromptRenderTimer();
    if (terminalName) {
      this.preserveTerminalName(terminalName);
    }
    this.writeEmitter.dispose();
    this.closeEmitter.dispose();
    this.nameEmitter.dispose();
    this.writeEmitter = this.createWriteEmitter();
    this.closeEmitter = new vscode.EventEmitter<number>();
    this.nameEmitter = new vscode.EventEmitter<string>();
  }

  retrySessionAttachment(pipe?: PipeMember): Promise<AttachmentResult> {
    if (this.attachment.state === "pending") return this.attachment.result;
    this.attachment.pipe = pipe;
    const result = this.attachment.begin("vscode-r");
    requestRuntimeSessionAttachment(this.runtimeHost());
    return result;
  }

  isRunning(): boolean {
    return this.rProcess !== null && (this.runtimeBackend?.isAlive(this.rProcess) ?? false);
  }

  requiresCloseConfirmation(): boolean {
    return this.isRunning();
  }

  setVscodeRSessionTerminal(terminal: vscode.Terminal | undefined): void {
    setRuntimeVscodeRTerminal(this.runtimeHost(), terminal);
  }

  getPid(): number | undefined {
    return this.getDisplayPid();
  }

  getTerminalName(): string {
    return this.customTerminalName ?? getRuntimeTerminalName(this.runtimeHost());
  }

  preserveTerminalName(terminalName: string): void {
    this.customTerminalName = isDefaultRuntimeTerminalName(terminalName)
      ? undefined
      : terminalName;
  }

  restoreDefaultTerminalName(): string {
    const terminalName = getRuntimeTerminalName(this.runtimeHost());
    this.customTerminalName = undefined;
    this.nameEmitter.fire(terminalName);
    return terminalName;
  }

  getPersistentSessionMetadata(): Pick<PersistedRTerminalState, "options" | "runtime"> | undefined {
    const runtime = this.runtimeBackend?.getReconnectInfo(this.rProcess);
    if (!runtime) {
      return undefined;
    }

    return {
      options: {
        rPath: this.options.rPath,
        rArgs: [...this.options.rArgs],
        bracketedPaste: this.options.bracketedPaste,
        cwd: this.options.cwd,
      },
      runtime,
    };
  }

  exportPersistentState(metadata = this.getPersistentSessionMetadata()): PersistedRTerminalState | undefined {
    if (!metadata) return undefined;
    return {
      ...metadata,
      ui: {
        replay: this.buildTerminalReplay(),
        replayColumns: this.dimensions.columns,
        replayRows: this.dimensions.rows,
        mode: this.mode,
        promptReady: this.promptReady,
        promptKind: this.promptKind,
        promptVisible: this.promptVisible,
        replyPromptText: this.replyPromptText,
        pendingPromptToken: this.pendingPromptToken,
        pendingInitialPromptGap: this.pendingInitialPromptGap,
        lastWriteEndedWithNewline: this.lastWriteEndedWithNewline,
        hasReceivedOutput: this.hasReceivedOutput,
        backendChildPid: this.backendChildPid,
      },
    };
  }

  private getDisplayPid(): number | undefined {
    if (typeof this.backendChildPid === "number") {
      return this.backendChildPid;
    }
    return this.runtimeBackend?.getPid(this.rProcess);
  }

  notifyDisplayPidChanged(): void {
    const nextPid = this.getDisplayPid();
    if (nextPid === this.lastKnownPid) {
      return;
    }
    this.lastKnownPid = nextPid;
    this.pidEmitter.fire(nextPid);
  }

  dispose(): Promise<void> {
    if (this.restoringPersistentSession && this.rProcess && !this.attachment.runtimeReady && !this.attachment.closing) {
      this.detachPersistentSession();
    }
    if (this.runtimeBackend?.hasCapability(this.rProcess, "ephemeral-session")) {
      return this.forceClose().finally(() => this.disposeView());
    }
    return this.disposeView();
  }

  private disposeView(): Promise<void> {
    const cleanup = this.releaseExtensionResources();
    this.writeEmitter.dispose();
    this.closeEmitter.dispose();
    this.nameEmitter.dispose();
    this.pidEmitter.dispose();
    return cleanup;
  }
}
