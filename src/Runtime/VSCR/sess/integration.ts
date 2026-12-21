import * as vscode from "vscode";
import * as path from "path";
import type { RuntimeHost } from "../../../Terminal/rTerminal/runtime";
import { BaseVscodeRSessionIntegration } from "../integration";
import type {
  WorkspaceData,
} from "../types";
import { SessProxy } from "./sessProxy";
import { PipeSecuritySelection, type PipeMember } from "../../sessions/windowsHelper";
import { SessionFailure, sessionFailure, captureNativeHostRetry, retryNativeHost } from "../../sessions/sessionFailure";

type VscodeRSessionInfo = {
  endpoint?: unknown;
  plotBackend?: unknown;
  [key: string]: unknown;
};

type VscodeRPreparation = vscode.Disposable & {
  readonly attachmentId: string;
  readonly scriptPath: string;
  readonly command: string;
};

type VscodeRSessionReference = {
  readonly sessionId: string;
  readonly connectionId: string;
  readonly attachmentId?: string;
};

type VscodeRSessionConnectionChange = {
  readonly kind: "connected" | "disconnected";
  readonly session: VscodeRSessionReference;
};

type VscodeRSessionApi = {
  prepareAttachment(options: {
    connection: { transport: "sess"; endpoint: string };
    autoActivate: false;
  }): Promise<VscodeRPreparation | undefined>;
  getConnectionInfo(): Promise<VscodeRSessionInfo | undefined>;
  getSessionReference(sessionId: string): VscodeRSessionReference | undefined;
  onDidChangeSessionConnection: vscode.Event<VscodeRSessionConnectionChange>;
  registerTerminalIntegration(terminal: vscode.Terminal, integration: {
    attach(token: vscode.CancellationToken): Promise<boolean>;
  }): vscode.Disposable;
  activate(
    sessionId: string,
    options?: { terminal?: vscode.Terminal; connectionId?: string; select?: boolean }
  ): Promise<boolean>;
};

type VscodeRExtensionApi = {
  session?: VscodeRSessionApi;
};

type VscodeRSessionConnection = {
  pipePath: string;
  plotBackend: string;
  prepareAttachment(endpoint: string): Promise<VscodeRPreparation | undefined>;
  getSessionReference(sessionId: string): VscodeRSessionReference | undefined;
  onDidChangeSessionConnection: vscode.Event<VscodeRSessionConnectionChange>;
  registerTerminalIntegration: VscodeRSessionApi["registerTerminalIntegration"];
  activateSession(
    sessionId: string,
    options?: { terminal?: vscode.Terminal; connectionId?: string; select?: boolean }
  ): Promise<boolean>;
};

const MAX_ATTACHMENT_ATTEMPTS = 3;
const ATTACHMENT_CONFIRMATION_TIMEOUT_MS = 1500;

const VSCODE_R_EXTENSION_ID = "REditorSupport.r";
const SESS_ASYNC_PROMPT_PATTERN = /(\r?\[sess\][^\r\n]*)(?:\r\n|\n){2}> ?/g;
const SESS_RECONNECT_NOISE_PATTERN =
  /\r?\[sess\] Failed to connect to IPC (?:pipe|endpoint): [^\r\n]*(?:\r\n|\n)?/g;

let connectionDiscovery: Promise<VscodeRSessionConnection | undefined> | undefined;
const proxiesByRuntimeSession = new Map<string, SessProxy>();
const connectionsByProxy = new WeakMap<SessProxy, VscodeRSessionConnection>();
const preparationsByRuntimeSession = new Map<string, VscodeRPreparation>();

async function discoverSessionConnection(): Promise<
  VscodeRSessionConnection | undefined
> {
  const extension = vscode.extensions.getExtension<VscodeRExtensionApi>(
    VSCODE_R_EXTENSION_ID
  );
  if (!extension) {
    return undefined;
  }

  let api: VscodeRExtensionApi | undefined;
  try {
    api = extension.isActive ? extension.exports : await extension.activate();
  } catch {
    return undefined;
  }

  const sessionApi = api?.session;
  if (
    !sessionApi ||
    typeof sessionApi.getConnectionInfo !== "function" ||
    typeof sessionApi.prepareAttachment !== "function" ||
    typeof sessionApi.activate !== "function" ||
    typeof sessionApi.getSessionReference !== "function" ||
    typeof sessionApi.onDidChangeSessionConnection !== "function" ||
    typeof sessionApi.registerTerminalIntegration !== "function"
  ) {
    return undefined;
  }

  try {
    const info = await sessionApi.getConnectionInfo();
    if (
      !info ||
      typeof info.endpoint !== "string" ||
      info.endpoint.length === 0
    ) {
      return undefined;
    }
    const plotBackend =
      typeof info.plotBackend === "string" && info.plotBackend.length > 0
        ? info.plotBackend
        : "auto";
    return {
      pipePath: info.endpoint,
      plotBackend,
      prepareAttachment: (endpoint: string) => sessionApi.prepareAttachment({
        connection: { transport: "sess", endpoint },
        autoActivate: false,
      }),
      getSessionReference: (sessionId: string) => sessionApi.getSessionReference(sessionId),
      onDidChangeSessionConnection: sessionApi.onDidChangeSessionConnection,
      registerTerminalIntegration: (
        terminal: vscode.Terminal,
        integration: { attach(token: vscode.CancellationToken): Promise<boolean> }
      ) => sessionApi.registerTerminalIntegration(terminal, integration),
      activateSession: (
        sessionId: string,
        options?: { terminal?: vscode.Terminal; connectionId?: string; select?: boolean }
      ) => sessionApi.activate(sessionId, options),
    };
  } catch {
    return undefined;
  }
}

function getSessionConnection(): Promise<VscodeRSessionConnection | undefined> {
  if (!connectionDiscovery) {
    connectionDiscovery = discoverSessionConnection().finally(() => {
      connectionDiscovery = undefined;
    });
  }
  return connectionDiscovery;
}

function getRStudioApiEnvValue(): "TRUE" | "FALSE" {
  return vscode.workspace.getConfiguration("r").get<boolean>("session.emulateRStudioAPI") === false
    ? "FALSE" : "TRUE";
}

const windows = process.platform === "win32";
const upstreamBySelection = new WeakMap<PipeSecuritySelection, Promise<VscodeRSessionConnection | undefined>>();

function upstreamFor(member?: PipeMember): Promise<VscodeRSessionConnection | undefined> {
  if (!member) return getSessionConnection();
  let connection = upstreamBySelection.get(member.selection);
  if (!connection) {
    connection = getSessionConnection();
    upstreamBySelection.set(member.selection, connection);
  }
  return connection;
}

export class SessVscodeRIntegration extends BaseVscodeRSessionIntegration {
  private connection: VscodeRSessionConnection | undefined;
  private connectionRefresh: Promise<VscodeRSessionConnection | undefined> | undefined;
  private connectionGeneration = 0;
  private proxy: SessProxy | undefined;
  private manualPipe?: PipeMember;
  private securityStarted = false;
  private preparingPipe = false;
  private submitted = false;
  private helperPath(): string {
    return path.join(this.host.extensionPath, "bundled", "bin", "R_CONSOLE_HOST.exe");
  }
  private retryLaunch = captureNativeHostRetry();
  private reconnectOperation: object | undefined;
  private reconnectAttempts = 0;
  private reconnectNoiseUntil = 0;
  private reconnectPending: boolean;
  private mainPromptObserved: boolean;
  private active = false;
  private registeredTerminal: vscode.Terminal | undefined;
  private terminalRegistration: vscode.Disposable | undefined;
  private terminalRegistrationGeneration = 0;
  private connectionEvents: vscode.Disposable | undefined;
  private expectedAttachmentId: string | undefined;
  private manualWaiter: {
    terminal: vscode.Terminal;
    resolve: (result: boolean) => void;
    cancellation: vscode.Disposable;
  } | undefined;
  private reconnectGeneration = 0;
  private attachmentWaiter: {
    resolve: (accepted: boolean) => void;
    timer?: ReturnType<typeof setTimeout>;
  } | undefined;
  private activationPending = false;
  private preparation: VscodeRPreparation | undefined;
  private initialBootstrapPending = false;
  private reconnectCommandRunning = false;
  private reconnectRetryBlocked = false;
  private needsProxyReplacement = false;
  private proxyWasAttached = false;
  private activationInFlight = false;
  private activationTriggeredWhileInFlight = false;
  private disposed = false;
  private managedRequest = false;

  constructor(host: RuntimeHost) {
    super(host);
    this.reconnectPending = Boolean(host.rProcess);
    this.mainPromptObserved = !this.reconnectPending;
    if (host.attachment) host.attachment.onClosing = () => {
      const pendingAttachment = !this.currentReference();
      this.initialBootstrapPending = false;
      this.cancelAttachmentWait();
      this.finishManualAttach(false);
      this.releasePreparation();
      if (pendingAttachment) {
        this.reconnectPending = false;
        this.reconnectRetryBlocked = true;
        this.clearConnection();
      }
    };
  }

  static disposeForRuntimeSession(sessionId: string): void {
    const proxy = proxiesByRuntimeSession.get(sessionId);
    proxiesByRuntimeSession.delete(sessionId);
    proxy?.dispose();
    const preparation = preparationsByRuntimeSession.get(sessionId);
    preparationsByRuntimeSession.delete(sessionId);
    preparation?.dispose();
  }

  override resetForStart(): void {
    this.disposed = false;
    this.securityStarted = false;
    this.preparingPipe = false;
    this.submitted = false;
    this.managedRequest = false;
    this.cancelAttachmentWait();
    this.finishManualAttach(false);
    this.clearConnection();
    this.releasePreparation();
    this.reconnectPending = false;
    this.mainPromptObserved = true;
    this.initialBootstrapPending = false;
    this.reconnectCommandRunning = false;
    this.reconnectRetryBlocked = false;
    this.needsProxyReplacement = false;
    this.activationPending = false;
    this.activationInFlight = false;
    this.activationTriggeredWhileInFlight = false;
    this.reconnectAttempts = 0;
    this.reconnectNoiseUntil = 0;
  }

  override async prepareStart(env: NodeJS.ProcessEnv): Promise<void> {
    // The vscode-R API owns package installation, consent, and sess setup.
    // The console owns only its private IPC proxy and the script's lifetime.
    delete env.R_CONSOLE_SESSION_BOOTSTRAP;
    delete env.SESS_DISCOVERY_FILE;
    delete env.SESS_ENDPOINT;
    delete env.SESS_PIPE;
    delete env.SESS_RSTUDIOAPI;
    delete env.SESS_PLOT_BACKEND;
    delete env.JGD_SOCKET;
    delete env.VSCODE_INIT_R;
    delete env.VSCODE_WATCHER_DIR;
    delete env.SESS_PORT;
    delete env.SESS_TOKEN;
    delete env.SESS_HOST;

    const generation = this.reconnectGeneration;
    const current = () => !this.disposed && generation === this.reconnectGeneration;
    try {
      const connection = await this.createProxiedConnection();
      if (!current()) return;
      if (!connection) {
        this.reconnectPending = true;
        this.reconnectRetryBlocked = true;
        void vscode.window.showWarningMessage(
          "R Console requires a compatible vscode-R installation to attach its session. The console will start without session integration."
        );
        return;
      }
      const preparation = await connection.prepareAttachment(connection.pipePath);
      if (!preparation || !current() || this.connection !== connection) {
        preparation?.dispose();
        if (current() && !preparation) {
          this.reconnectPending = true;
          this.reconnectRetryBlocked = true;
          void vscode.window.showWarningMessage("R Console could not prepare its vscode-R session attachment.");
        }
        return;
      }
      this.releasePreparation();
      this.preparation = preparation;
      this.expectedAttachmentId = preparation.attachmentId;
      this.initialBootstrapPending = true;
      env.R_CONSOLE_SESSION_BOOTSTRAP = preparation.scriptPath;
      // Preserve the R-visible backend preference; vscode-R owns device setup.
      env.SESS_PLOT_BACKEND = connection.plotBackend;
      env.SESS_RSTUDIOAPI = getRStudioApiEnvValue();
    } catch (error) {
      if (!current()) return;
      if (error instanceof SessionFailure && error.stage === "launch") throw error;
      this.reconnectPending = true;
      this.reconnectRetryBlocked = true;
      void vscode.window.showWarningMessage(
        error instanceof SessionFailure
          ? `R Console will start without vscode-R session features. ${error.message}`
          : `R Console could not prepare its vscode-R connection: ${String(error)}`
      );
    }
  }

  override afterRuntimeStarted(): void {
    if (this.proxy && this.host.rProcess) {
      proxiesByRuntimeSession.set(this.host.rProcess.sessionId, this.proxy);
    }
    if (this.preparation && this.host.rProcess) {
      const sessionId = this.host.rProcess.sessionId;
      const previous = preparationsByRuntimeSession.get(sessionId);
      if (previous !== this.preparation) { previous?.dispose(); }
      preparationsByRuntimeSession.set(sessionId, this.preparation);
    }
  }

  override attachRuntime(): void {
    // Windows resolves the selected pipe once live runtime state arrives.
    if (!this.reconnectPending && !windows) {
      void this.resolveCurrentConnection();
    }
  }

  override handleHostConnected(): void {
    if (!windows && this.reconnectPending && this.active) {
      void this.resolveCurrentConnection();
    }
  }

  override handleRuntimeState(): void {
    if (this.host.attachment?.closing || (windows && this.host.attachment?.state === "failed")) return;
    if (this.host.attachment?.managed && this.host.attachment.state === "pending") this.managedRequest = true;
    if (this.currentReference()) this.host.attachment?.ready();
    else if (this.reconnectRetryBlocked && this.host.attachment?.state === "pending") {
      this.host.attachment.fail("vscode-r", "vscode-R session preparation was unavailable. The R console remains usable.");
    } else if (windows && this.reconnectPending && this.host.attachment?.runtimeReady !== false && !this.securityStarted) {
      this.prepareWindowsPipe();
    }
  }

  private prepareWindowsPipe(): void {
    this.securityStarted = true;
    this.preparingPipe = true;
    const generation = this.reconnectGeneration;
    void this.resolveCurrentConnection().then(connection => {
      if (generation !== this.reconnectGeneration || this.disposed) return;
      this.preparingPipe = false;
      if (this.reconnectRetryBlocked) return;
      if (!connection) { this.failWindowsAttachment("vscode-R session preparation was unavailable."); return; }
      if (this.currentReference()) {
        this.reconnectPending = false;
        this.host.attachment?.ready();
        this.activationPending = true;
        this.flushActivation();
      } else void this.reconnectRestoredRuntime();
    });
  }

  private failWindowsAttachment(reason: string): void {
    this.reconnectRetryBlocked = true;
    this.reconnectPending = false;
    this.managedRequest = false;
    const message = reason + " The R console remains usable without vscode-R session features.";
    this.host.attachment?.fail("vscode-r", message);
    if (!this.host.attachment?.managed && !this.host.attachment?.onFailure) void vscode.window.showWarningMessage(message);
    this.finishManualAttach(false);
  }

  override requestAttachment(): void {
    this.retryLaunch = captureNativeHostRetry();
    this.managedRequest = true;
    this.reconnectPending = true;
    this.reconnectRetryBlocked = false;
    this.reconnectAttempts = 0;
    if (windows) this.prepareWindowsPipe();
    else void this.reconnectRestoredRuntime();
  }

  override handleInputChanged(): void {
    if (windows && (!this.reconnectPending || this.reconnectRetryBlocked)) return;
    void this.reconnectRestoredRuntime();
  }

  override handleMainPrompt(): void {
    if (this.host.attachment?.closing) {
      this.reconnectCommandRunning = false;
      return;
    }
    // A restored runtime can replay old prompts before reporting its live
    // state. Refresh a reused proxy only on the first live main prompt.
    if (!this.mainPromptObserved && this.host.attachment?.runtimeReady !== false) {
      this.mainPromptObserved = true;
      void this.proxy?.requestWorkspace();
    }
    if (this.initialBootstrapPending) {
      this.initialBootstrapPending = false;
      this.releasePreparation();
      // The initial prompt can precede upstream acceptance of the bootstrap.
      if (windows && !this.currentReference()) {
        const generation = this.reconnectGeneration;
        this.attachmentWaiter = { resolve: accepted => {
          if (accepted || this.disposed || generation !== this.reconnectGeneration) return;
          this.clearConnection();
          this.failWindowsAttachment("vscode-R session attachment was not accepted.");
        } };
        this.startAttachmentTimeout();
      } else if (!windows && !this.proxy?.getSessionId()) {
        this.reconnectPending = true;
        this.reconnectRetryBlocked = true;
        this.host.attachment?.fail("vscode-r", "vscode-R session attachment was not accepted. The R console remains usable.");
      }
    }
    if (this.reconnectCommandRunning) {
      this.reconnectCommandRunning = false;
      this.releasePreparation();
      if (this.reconnectPending) {
        // R has finished the command; upstream acceptance can arrive afterwards.
        if (this.attachmentWaiter) this.startAttachmentTimeout();
        else void this.reconnectRestoredRuntime();
      } else {
        this.flushActivation();
      }
      return;
    }
    if (this.reconnectPending) {
      if ((this.active || this.managedRequest) && !this.reconnectRetryBlocked) {
        void this.reconnectRestoredRuntime();
      }
      return;
    }
    this.flushActivation();
  }

  override setActive(active: boolean, terminal?: vscode.Terminal): void {
    const becameActive = active && !this.active;
    this.active = active;
    if (this.host.attachment?.closing) return;
    if (!windows && becameActive && !this.reconnectOperation && !this.reconnectCommandRunning) {
      this.reconnectRetryBlocked = false;
      this.reconnectAttempts = 0;
    }
    if (active && terminal) {
      this.setTerminal(terminal);
    }
    if (active) { this.activationPending = true; }
    if (!active) {
      return;
    }
    if (windows && this.reconnectRetryBlocked) return;
    if (this.reconnectPending) {
      if (this.reconnectRetryBlocked) { return; }
      if (!this.mainPromptObserved || !this.canSubmitHiddenCommand()) {
        if (!windows) void this.resolveCurrentConnection();
      } else {
        void this.reconnectRestoredRuntime();
      }
      return;
    }
    this.flushActivation();
  }

  override getCachedWorkspaceData(): WorkspaceData | undefined {
    return this.proxy?.getWorkspaceData();
  }

  override filterRuntimeOutput(text: string): string {
    let filtered = text.replace(SESS_ASYNC_PROMPT_PATTERN, "$1\r\n");
    if (this.reconnectPending || this.reconnectNoiseUntil > Date.now()) {
      filtered = filtered.replace(SESS_RECONNECT_NOISE_PATTERN, "");
    }
    return filtered;
  }

  override handleRuntimeExit(): void {
    this.disposed = true;
    this.managedRequest = false;
    this.cancelAttachmentWait();
    this.finishManualAttach(false);
    this.clearConnection();
    this.releasePreparation();
    this.reconnectPending = false;
    this.activationPending = false;
    const sessionId = this.host.rProcess?.sessionId;
    if (sessionId) {
      const remaining = preparationsByRuntimeSession.get(sessionId);
      preparationsByRuntimeSession.delete(sessionId);
      remaining?.dispose();
    }
  }

  override disposeUi(): void {
    this.managedRequest = false;
    this.cancelAttachmentWait();
    if (windows) this.finishManualAttach(false);
    this.setActive(false);
    this.setTerminal(undefined);
    this.connectionEvents?.dispose();
    this.connectionEvents = undefined;
    this.proxy?.setWorkspaceDataListener(undefined);
    this.proxy?.setConnectionListener(undefined);
  }

  private releasePreparation(): void {
    const preparation = this.preparation;
    this.preparation = undefined;
    const sessionId = this.host.rProcess?.sessionId;
    if (sessionId && preparationsByRuntimeSession.get(sessionId) === preparation) {
      preparationsByRuntimeSession.delete(sessionId);
    }
    preparation?.dispose();
  }

  private clearConnection(): void {
    this.connectionGeneration++;
    this.proxyWasAttached = false;
    this.connectionEvents?.dispose();
    this.connectionEvents = undefined;
    this.expectedAttachmentId = undefined;
    const proxy = this.proxy;
    this.connection = undefined;
    this.proxy = undefined;
    const sessionId = this.host.rProcess?.sessionId;
    if (sessionId && proxiesByRuntimeSession.get(sessionId) === proxy) {
      proxiesByRuntimeSession.delete(sessionId);
    }
    proxy?.dispose();
  }

  private bindProxyListeners(proxy: SessProxy): void {
    proxy.setWorkspaceDataListener((data) => this.handleWorkspaceData(data), async () => {
      if (this.disposed || this.proxy !== proxy || this.host.attachment?.closing) return undefined;
      const result = await this.host.runtimeBackend?.inspectMemberNames?.(this.host.rProcess,
        { target: "workspace", root: ".GlobalEnv", steps: [] });
      return result?.status === "workspace" ? result.data : undefined;
    });
    proxy.setConnectionListener((state) => {
      if (this.proxy !== proxy || this.disposed || this.host.attachment?.closing) { return; }
      if (state === "attached") {
        this.proxyWasAttached = true;
        // The proxy saw an attach request; vscode-R may not have accepted it yet.
        this.activationPending = true;
        this.flushActivation();
      } else {
        if (windows) {
          this.initialBootstrapPending = false;
          this.cancelAttachmentWait();
          this.clearConnection();
          this.releasePreparation();
          this.failWindowsAttachment("The vscode-R session disconnected.");
          return;
        }
        this.needsProxyReplacement = true;
        this.reconnectPending = true;
        this.activationPending = true;
        this.reconnectRetryBlocked = false;
        if (this.active && this.canSubmitHiddenCommand()) {
          void this.reconnectRestoredRuntime();
        }
      }
    });
    this.connectionEvents?.dispose();
    this.connectionEvents = this.connection?.onDidChangeSessionConnection((change) => {
      if (this.disposed || this.proxy !== proxy) { return; }
      if (this.host.attachment?.closing) return;
      if (windows && (this.reconnectRetryBlocked ||
          (this.reconnectPending && !this.expectedAttachmentId))) return;
      if (change.kind !== "connected" || change.session.sessionId !== proxy.getSessionId()) { return; }
      if (this.expectedAttachmentId && change.session.attachmentId !== this.expectedAttachmentId) { return; }
      this.reconnectPending = false;
      this.reconnectRetryBlocked = false;
      this.reconnectAttempts = 0;
      this.completeAttachmentWait(true);
      this.host.attachment?.ready();
      this.managedRequest = false;
      this.activationPending = true;
      this.flushActivation();
    });
  }

  private async createProxiedConnection(member?: PipeMember): Promise<
    VscodeRSessionConnection | undefined
  > {
    const generation = this.connectionGeneration;
    const upstreamConnection = await upstreamFor(member);
    if (!upstreamConnection || generation !== this.connectionGeneration) {
      return undefined;
    }

    const proxy = new SessProxy({
      upstreamPipePath: upstreamConnection.pipePath,
      runtimeHostPath: this.helperPath(),
      security: member,
    });
    try {
      const pipePath = await proxy.start();
      if (generation !== this.connectionGeneration) {
        proxy.dispose();
        return undefined;
      }
      connectionsByProxy.set(proxy, upstreamConnection);
      this.clearConnection();
      this.proxy = proxy;
      this.needsProxyReplacement = false;
      this.connection = { ...upstreamConnection, pipePath };
      this.bindProxyListeners(proxy);
      const sessionId = this.host.rProcess?.sessionId;
      if (sessionId) {
        proxiesByRuntimeSession.set(sessionId, proxy);
      }
      return this.connection;
    } catch (error) {
      proxy.dispose();
      if (error instanceof SessionFailure) throw error;
      return undefined;
    }
  }

  private async resolveCurrentConnection(): Promise<
    VscodeRSessionConnection | undefined
  > {
    const member = windows ? this.manualPipe ?? this.host.attachment?.pipe : undefined;
    try { return await this.resolveProxy(member); }
    finally { member?.finish(); }
  }

  private async resolveProxy(member?: PipeMember): Promise<
    VscodeRSessionConnection | undefined
  > {
    if (this.connection && this.proxy && !this.needsProxyReplacement &&
        (!this.proxyWasAttached || this.proxy.isConnected())) {
      return this.connection;
    }

    const sessionId = this.host.rProcess?.sessionId;
    const proxy = sessionId ? proxiesByRuntimeSession.get(sessionId) : undefined;
    const pipePath = proxy?.getPipePath();
    const upstreamConnection = proxy ? connectionsByProxy.get(proxy) : undefined;
    if (proxy?.isConnected() && proxy.getSessionId() && pipePath && upstreamConnection) {
      this.proxy = proxy;
      this.proxyWasAttached = true;
      this.connection = { ...upstreamConnection, pipePath };
      this.bindProxyListeners(proxy);
      // The prompt can also precede proxy reuse. No new sess attach event
      // will announce changes made while the terminal had no reader.
      if (this.mainPromptObserved) void proxy.requestWorkspace();
      return this.connection;
    }
    if (proxy && sessionId) {
      proxiesByRuntimeSession.delete(sessionId);
      proxy.dispose();
    }

    if (!this.connectionRefresh) {
      const generation = this.reconnectGeneration;
      const refresh = this.retryLaunch(() => this.createProxiedConnection(member)).catch(error => {
        if (this.disposed || generation !== this.reconnectGeneration) return undefined;
        this.reconnectPending = true;
        this.reconnectRetryBlocked = true;
        const failure = sessionFailure(error, "attachment");
        const message = `${failure.message} The R console remains usable. Retry through Manage Persistent Sessions.`;
        if (this.host.attachment?.failure?.message !== message) {
          this.host.attachment?.fail("vscode-r", message);
          if (!failure.reported && !this.host.attachment?.managed && !this.host.attachment?.onFailure) {
            void vscode.window.showWarningMessage(message);
          }
        }
        failure.reported = true;
        this.managedRequest = false;
        this.finishManualAttach(false);
        return undefined;
      }).finally(() => {
        if (this.connectionRefresh === refresh) this.connectionRefresh = undefined;
      });
      this.connectionRefresh = refresh;
    }
    await this.connectionRefresh;
    return this.connection;
  }

  private handleWorkspaceData(data: WorkspaceData): void {
    this.host.onSessionDataChanged(data);
    // Workspace data can precede acceptance of the attach handshake.
    this.flushActivation();
  }

  private canSubmitHiddenCommand(): boolean {
    return Boolean(
      (!this.host.attachment || this.host.attachment.runtimeReady) &&
        this.host.mode === "ready" &&
        this.host.promptReady &&
        this.host.promptKind === "main" &&
        this.host.activeSubmission === null &&
        !this.host.submissionPending &&
        !this.host.hasPendingInput?.() &&
        this.host.inputState.text.length === 0 &&
        this.host.runtimeBackend?.canUseSessionCommands(this.host.rProcess)
    );
  }

  private submitHiddenCommand(code: string): boolean {
    const sent = this.host.runtimeBackend?.sendSessionCommand(this.host.rProcess, {
      type: "submit",
      code,
    }) ?? false;
    if (!sent) {
      return false;
    }

    this.host.clearPromptRenderTimer();
    if (this.host.promptVisible) {
      this.host.clearInputRender();
      this.host.promptVisible = false;
    }
    this.host.pendingPromptToken = false;
    if (this.host.mode !== "closed") {
      this.host.mode = "executing";
    }
    return true;
  }

  /** Register the recovery handler immediately, without waiting for a shell PID. */
  override setTerminal(terminal: vscode.Terminal | undefined): void {
    if (this.registeredTerminal === terminal && (!terminal || this.terminalRegistration)) { return; }
    this.terminalRegistrationGeneration++;
    const generation = this.terminalRegistrationGeneration;
    this.terminalRegistration?.dispose();
    this.terminalRegistration = undefined;
    this.registeredTerminal = terminal;
    this.activationPending = true;
    if (!terminal) {
      this.finishManualAttach(false);
      return;
    }
    void Promise.resolve(this.connection ?? getSessionConnection()).then((connection) => {
      if (!connection || this.disposed || this.registeredTerminal !== terminal ||
          generation !== this.terminalRegistrationGeneration) { return; }
      const registration = connection.registerTerminalIntegration(terminal, {
        attach: (token) => this.attachManually(terminal, token),
      });
      if (this.disposed || this.registeredTerminal !== terminal ||
          generation !== this.terminalRegistrationGeneration) {
        registration.dispose();
        return;
      }
      this.terminalRegistration = registration;
      this.flushActivation();
    }).catch((error) => {
      if (!this.disposed && this.registeredTerminal === terminal) {
        void vscode.window.showWarningMessage(
          `R Console could not register its vscode-R attach handler: ${String(error)}`
        );
      }
    });
  }

  private currentReference(): VscodeRSessionReference | undefined {
    const proxy = this.proxy;
    const sessionId = proxy?.getSessionId();
    if (!proxy?.isConnected() || !sessionId) { return undefined; }
    const reference = this.connection?.getSessionReference(sessionId);
    if (!reference || (this.expectedAttachmentId &&
        reference.attachmentId !== this.expectedAttachmentId)) { return undefined; }
    return reference;
  }

  private finishManualAttach(result: boolean, resumeOnFocus = false): void {
    const waiter = this.manualWaiter;
    this.manualWaiter = undefined;
    if (!waiter) { return; }
    if (!result && !(resumeOnFocus && this.currentReference())) {
      this.cancelAttachmentWait();
      if (this.reconnectPending && (!windows || this.submitted)) this.clearConnection();
      const attachment = this.host.attachment;
      const resume = resumeOnFocus && !this.disposed && !attachment?.closing &&
        !!this.host.rProcess && this.registeredTerminal === waiter.terminal;
      this.reconnectPending = resume;
      this.reconnectRetryBlocked = !resume;
      if (resume) {
        this.managedRequest = false;
        this.reconnectAttempts = 0;
        this.securityStarted = !!this.connection;
      } else if (!this.disposed && attachment?.runtimeReady && attachment.state === "pending") {
        attachment.fail("vscode-r", "vscode-R session attachment was cancelled.");
      }
    }
    this.manualPipe?.finish();
    this.manualPipe = undefined;
    waiter.cancellation.dispose();
    waiter.resolve(result);
  }

  private async attachManually(
    terminal: vscode.Terminal, token: vscode.CancellationToken
  ): Promise<boolean> {
    if (token.isCancellationRequested || this.disposed || this.host.attachment?.closing || this.registeredTerminal !== terminal ||
        !this.host.rProcess) { return false; }
    const reference = this.currentReference();
    if (reference && this.connection) {
      return this.connection.activateSession(reference.sessionId, {
        terminal, connectionId: reference.connectionId, select: false,
      });
    }
    if (this.manualWaiter || this.preparingPipe || this.reconnectOperation || !this.canSubmitHiddenCommand()) { return false; }
    if (windows) {
      // Explicit recovery supersedes a bootstrap still awaiting acceptance.
      if (this.attachmentWaiter) {
        this.cancelAttachmentWait();
        this.clearConnection();
      }
      this.manualPipe = new PipeSecuritySelection().member();
      this.retryLaunch = retryNativeHost(this.helperPath(), captureNativeHostRetry);
      this.securityStarted = true;
    }
    this.reconnectAttempts = 0;
    this.reconnectPending = true;
    this.reconnectRetryBlocked = false;
    this.activationPending = true;
    return new Promise<boolean>((resolve) => {
      const cancellation = token.onCancellationRequested(() => this.finishManualAttach(false, true));
      const waiter = this.manualWaiter = { terminal, resolve, cancellation };
      if (token.isCancellationRequested) { this.finishManualAttach(false, true); return; }
      void this.reconnectRestoredRuntime(true).then(() => {
        if (this.manualWaiter !== waiter) return;
        if (!this.reconnectOperation && !this.reconnectCommandRunning &&
            !this.currentReference() && !this.proxy?.getSessionId()) {
          this.finishManualAttach(false);
        } else {
          this.flushActivation();
        }
      }, () => { if (this.manualWaiter === waiter) this.finishManualAttach(false); });
    });
  }

  private flushActivation(): void {
    if (this.host.attachment?.closing || (windows && this.reconnectRetryBlocked)) return;
    if (!this.activationPending || (this.host.attachment && !this.host.attachment.runtimeReady)) { return; }
    if (this.activationInFlight) {
      this.activationTriggeredWhileInFlight = true;
      return;
    }
    const reference = this.currentReference();
    const proxy = this.proxy;
    const activateSession = this.connection?.activateSession;
    const terminal = this.registeredTerminal;
    if (!reference || !proxy || !terminal || !activateSession) { return; }
    const select = this.active && !this.manualWaiter;
    this.activationPending = false;
    this.activationInFlight = true;
    void activateSession(reference.sessionId, {
      terminal, connectionId: reference.connectionId, select,
    }).then((activated) => {
      if (this.disposed || this.proxy !== proxy || this.registeredTerminal !== terminal) { return; }
      if (activated && this.currentReference()?.connectionId === reference.connectionId) {
        this.reconnectPending = false;
        this.reconnectRetryBlocked = false;
        this.reconnectAttempts = 0;
        this.completeAttachmentWait(true);
        this.host.attachment?.ready();
        this.managedRequest = false;
        if (this.manualWaiter?.terminal === terminal) { this.finishManualAttach(true); }
      } else {
        this.activationPending = true;
      }
    }).catch(() => {
      if (!this.disposed && this.proxy === proxy) { this.activationPending = true; }
    }).finally(() => {
      this.activationInFlight = false;
      if (this.activationTriggeredWhileInFlight) {
        this.activationTriggeredWhileInFlight = false;
        this.flushActivation();
      }
    });
  }

  private completeAttachmentWait(accepted: boolean): void {
    const waiter = this.attachmentWaiter;
    this.attachmentWaiter = undefined;
    if (!waiter) return;
    if (waiter.timer) clearTimeout(waiter.timer);
    waiter.resolve(accepted);
  }

  private cancelAttachmentWait(): void {
    this.retryLaunch = action => action();
    this.reconnectGeneration++;
    this.reconnectOperation = undefined;
    this.connectionGeneration++;
    this.connectionRefresh = undefined;
    if (windows) {
      this.preparingPipe = false;
      this.host.attachment?.pipe?.finish();
      if (this.host.attachment) this.host.attachment.pipe = undefined;
      this.manualPipe?.finish();
    }
    this.completeAttachmentWait(false);
  }

  private startAttachmentTimeout(): void {
    const waiter = this.attachmentWaiter;
    if (!waiter || waiter.timer) return;
    waiter.timer = setTimeout(() => {
      if (this.attachmentWaiter === waiter) this.completeAttachmentWait(false);
    }, ATTACHMENT_CONFIRMATION_TIMEOUT_MS);
  }

  private async reconnectRestoredRuntime(force = false): Promise<void> {
    if (this.host.attachment?.closing) return;
    if (windows && (this.preparingPipe || this.reconnectRetryBlocked ||
        (this.host.attachment?.pipe && !this.securityStarted))) return;
    if (this.disposed || !this.reconnectPending || this.reconnectOperation ||
        this.reconnectCommandRunning || (!force && (this.reconnectRetryBlocked || (!this.active && !this.managedRequest))) ||
        !this.mainPromptObserved || !this.canSubmitHiddenCommand()) return;

    if (this.host.attachment && this.host.attachment.state !== "pending") {
      this.host.attachment.begin("vscode-r", false);
    }
    const generation = this.reconnectGeneration;
    const manual = this.manualWaiter;
    const managed = this.managedRequest;
    const current = () => !this.disposed && generation === this.reconnectGeneration &&
      (managed ? this.managedRequest : force ? manual !== undefined && this.manualWaiter === manual && this.registeredTerminal === manual.terminal : this.active);
    const operation = {};
    this.reconnectOperation = operation;
    this.reconnectNoiseUntil = Date.now() + 10000;
    try {
      while (this.reconnectAttempts < MAX_ATTACHMENT_ATTEMPTS) {
        if (!current() || !this.reconnectPending || !this.canSubmitHiddenCommand()) return;
        this.reconnectAttempts++;
        try {
          this.submitted = false;
          const reuseOnly = windows && (this.reconnectAttempts > 1 || (this.securityStarted && !force));
          const connection = reuseOnly ? this.connection : await this.resolveCurrentConnection();
          if (!current()) return;
          if (this.reconnectRetryBlocked) return;
          if (!connection) throw new Error("vscode-R session connection unavailable");
          if (this.currentReference()) {
            this.reconnectAttempts = 0;
            this.reconnectPending = false;
            this.host.attachment?.ready();
            this.managedRequest = false;
            this.activationPending = true;
            this.flushActivation();
            return;
          }
          const preparation = await connection.prepareAttachment(connection.pipePath);
          if (!current() || this.connection !== connection || !this.canSubmitHiddenCommand() || !this.reconnectPending) {
            preparation?.dispose();
            return;
          }
          if (!preparation) throw new Error("vscode-R attachment preparation unavailable");
          this.releasePreparation();
          this.preparation = preparation;
          this.expectedAttachmentId = preparation.attachmentId;
          const runtimeSessionId = this.host.rProcess?.sessionId;
          if (runtimeSessionId) {
            const previous = preparationsByRuntimeSession.get(runtimeSessionId);
            if (previous !== preparation) previous?.dispose();
            preparationsByRuntimeSession.set(runtimeSessionId, preparation);
          }
          // Upstream owns sess setup. Await acceptance and R's prompt before retrying.
          const command = `Sys.setenv(SESS_PLOT_BACKEND = ${JSON.stringify(connection.plotBackend)}, SESS_RSTUDIOAPI = ${JSON.stringify(getRStudioApiEnvValue())}); ${preparation.command}`;
          const accepted = new Promise<boolean>(resolve => { this.attachmentWaiter = { resolve }; });
          this.reconnectCommandRunning = true;
          this.submitted = true;
          if (!this.submitHiddenCommand(command)) {
            this.reconnectCommandRunning = false;
            this.completeAttachmentWait(false);
          }
          if (await accepted) return;
        } catch {
          if (!current()) return;
          // Preparation/transport failure consumes this attempt; R stays available.
          this.completeAttachmentWait(false);
        }
        if (!current()) return;
        this.releasePreparation();
        if (windows) {
          this.expectedAttachmentId = undefined;
          // Only a definitely unsent attempt can safely reuse this listener.
          if (!this.submitted && this.connection && this.proxy && !this.needsProxyReplacement &&
              (!this.proxyWasAttached || this.proxy.isConnected())) continue;
          this.clearConnection();
          break;
        }
        // Retire the failed endpoint so delayed attach events cannot satisfy a retry.
        this.clearConnection();
      }
      if (current() && this.reconnectPending) {
        this.reconnectRetryBlocked = true;
        if (windows) {
          this.failWindowsAttachment(`Could not attach to vscode-R after ${this.reconnectAttempts} attempt${this.reconnectAttempts === 1 ? "" : "s"}.`);
          return;
        }
        const message = "Could not attach to vscode-R after 3 attempts. The R console remains usable without vscode-R session features.";
        this.host.attachment?.fail("vscode-r", message);
        this.managedRequest = false;
        if (!this.host.attachment?.managed && !this.host.attachment?.onFailure) void vscode.window.showWarningMessage(`${message} Retry through Manage Persistent Sessions later.`);
        this.finishManualAttach(false);
      }
    } finally {
      if (this.reconnectOperation === operation) {
        this.reconnectOperation = undefined;
      }
    }
  }
}

export function disposeSessProxyForRuntimeSession(sessionId: string): void {
  SessVscodeRIntegration.disposeForRuntimeSession(sessionId);
}
