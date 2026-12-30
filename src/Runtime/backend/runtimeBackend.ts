import { readSessionCredential, readSessionConnection, isSessionConnectionInfo, isSessionRegistryIdentity } from "../sessions/sessionRegistryKey";
import { WindowsRuntimeSelection, type PreparedSessionAttachment, type RuntimeAccess } from "../sessions/windowsRuntimeSelection";
import { randomBytes, randomUUID } from "crypto";
import { authenticateBackendSocket, BackendAuthenticationError } from "./backendAuthentication";
import { ChildProcess, SpawnOptions } from "child_process";
import { MAX_CONNECTION_ATTEMPTS, RECONNECT_RETRY_MS, WINDOWS_BROKER_BUDGET_MS,
  nativeHostLaunchFailure, nativeHostLaunchPaused, SessionFailure, spawnNativeHost, withNativeHostLaunch } from "../sessions/sessionFailure";
import * as fs from "fs";
import * as net from "net";
import * as path from "path";
import { StringDecoder } from "string_decoder";
import {
  type BackendCapability,
  type BackendControlEvent,
  type MemberInspectionQuery,
  type MemberInspectionResult,
  type BackendDialogResult,
  BackendFrameSizeError,
  BACKEND_PROTOCOL_VERSION,
  BackendProtocolVersionError,
  assertBackendProtocolVersion,
  MAX_BACKEND_FRAME_BYTES,
  encodeDialogResultFrame,
  encodeInterruptFrame,
  encodeParseStatusRequestFrame,
  encodeMemberNamesRequestFrame,
  encodeReplyInputFrame,
  encodeSetWidthFrame,
  encodeShutdownFrame,
  encodeSubmitFrame,
  parseBackendFrames,
} from "./backendProtocol";

export type RegisterRuntime = (runtime: RuntimeSessionReconnectInfo, deadline?: number) => Promise<RuntimeSessionReconnectInfo | void>;
type RuntimeStartup = { persistent: boolean; runtime: RuntimeSessionReconnectInfo };
type RuntimeBackendStartOptions = Pick<SpawnOptions, "cwd" | "env"> & {
  externalMathLibraryFolder?: string;
  registerRuntime?: RegisterRuntime;
};

type RuntimeBackendHandlers = {
  onStdout?: (data: string) => void;
  onStderr?: (data: string) => void;
  onControl?: (event: BackendControlEvent) => void;
  onExit?: (code: number) => void;
  onError?: (error: Error) => void;
};

type RuntimeSessionCommand =
  | {
      type: "submit";
      code: string;
    }
  | {
      type: "interrupt";
    }
  | {
      type: "reply-input";
      text: string;
    }
  | {
      type: "set-width";
      columns: number;
    }
  | {
      type: "dialog-result";
      result: BackendDialogResult;
    };

export type RuntimeSessionReconnectInfo = {
  protocolVersion: number;
  sessionId: string;
  port: number;
  pid?: number;
};

export type RuntimeSessionHandle = {
  readonly sessionId: string;
};

type BackendSessionState = {
  capabilities: Set<BackendCapability>;
  hostConnected: boolean;
  reconnectReady?: boolean;
  nextRequestId: number;
  pendingMemberRequests: Map<number, { resolve: (result: MemberInspectionResult) => void; timeout: NodeJS.Timeout }>;
  pendingParseRequests: Map<
    number,
    {
      resolve: (status: number) => void;
      reject: (error: Error) => void;
      timeout: NodeJS.Timeout;
    }
  >;
  child?: ChildProcess;
  childListenersAttached: boolean;
  startup?: Promise<RuntimeStartup>;
  registerRuntime?: RuntimeBackendStartOptions["registerRuntime"];
  initialCredential?: Buffer;
  preparedConnection?: PreparedSessionAttachment;
  pendingConnect?: AbortController;
  reconnectInfo: Partial<RuntimeSessionReconnectInfo> & Pick<RuntimeSessionReconnectInfo, "sessionId">;
  socket?: net.Socket;
  socketCarry: Buffer;
  explicitClose: boolean;
  attachGeneration: number;
  handlers?: RuntimeBackendHandlers;
};

const PARSE_STATUS_TIMEOUT_MS = 150;
const MEMBER_NAMES_TIMEOUT_MS = 500;
const STARTUP_TIMEOUT_MS = 5000;
const INITIAL_CONNECT_GRACE_MS = 60000;
const PERSISTENT_RECONNECT_GRACE_MS = 0;

export interface RuntimeBackend {
  start(args: string[], options: RuntimeBackendStartOptions): RuntimeSessionHandle;
  reconnect(info: RuntimeSessionReconnectInfo, prepared?: PreparedSessionAttachment): RuntimeSessionHandle;
  attach(session: RuntimeSessionHandle, handlers: RuntimeBackendHandlers): void;
  detach(session: RuntimeSessionHandle): void;
  hasCapability(session: RuntimeSessionHandle | null, capability: BackendCapability): boolean;
  canUseSessionCommands(session: RuntimeSessionHandle | null): boolean;
  sendSessionCommand(session: RuntimeSessionHandle | null, command: RuntimeSessionCommand): boolean;
  requestParseStatus(session: RuntimeSessionHandle | null, code: string): Promise<number> | undefined;
  inspectMemberNames(session: RuntimeSessionHandle | null, query: MemberInspectionQuery): Promise<MemberInspectionResult> | undefined;
  close(session: RuntimeSessionHandle): void;
  closeAndWait(session: RuntimeSessionHandle, selection?: WindowsRuntimeSelection): Promise<void>;
  isAlive(session: RuntimeSessionHandle | null): boolean;
  getPid(session: RuntimeSessionHandle | null): number | undefined;
  getReconnectInfo(session: RuntimeSessionHandle | null): RuntimeSessionReconnectInfo | undefined;
}

export class RustSidecarRuntimeBackend implements RuntimeBackend {
  private readonly sessionStates = new WeakMap<RuntimeSessionHandle, BackendSessionState>();

  constructor(private readonly sidecarPath: string) {}

  start(args: string[], options: RuntimeBackendStartOptions): RuntimeSessionHandle {
    const sessionId = randomUUID();
    const authToken = randomBytes(32).toString("hex");
    const spawnOptions: SpawnOptions = {
      cwd: options.cwd,
      env: {
        ...options.env,
        VSC_R_BACKEND_SESSION_ID: sessionId,
        VSC_R_BACKEND_AUTH_TOKEN: authToken,
        VSC_R_BACKEND_INITIAL_CONNECT_GRACE_MS: String(INITIAL_CONNECT_GRACE_MS),
        VSC_R_BACKEND_RECONNECT_GRACE_MS: String(PERSISTENT_RECONNECT_GRACE_MS),
      },
      detached: true,
      stdio: ["ignore", "pipe", "ignore"],
      windowsHide: true,
    };

    if (nativeHostLaunchPaused(this.sidecarPath)) throw nativeHostLaunchFailure(this.sidecarPath);
    const handle: RuntimeSessionHandle = {
      sessionId,
    };

    const state: BackendSessionState = {
      capabilities: new Set<BackendCapability>(),
      hostConnected: false,
      nextRequestId: 0,
      pendingParseRequests: new Map(),
      pendingMemberRequests: new Map(),
      childListenersAttached: false,
      registerRuntime: options.registerRuntime,
      initialCredential: Buffer.from(authToken, "ascii"),
      reconnectInfo: { sessionId },
      socketCarry: Buffer.alloc(0),
      explicitClose: false,
      attachGeneration: 0,
    };
    this.sessionStates.set(handle, state);
    state.startup = withNativeHostLaunch(this.sidecarPath, () => {
      if (state.explicitClose) throw new Error("Runtime startup was cancelled");
      // Host flags precede the R executable. R arguments cannot select native libraries.
      const hostArgs = options.externalMathLibraryFolder
        ? ["--external-math-dir", options.externalMathLibraryFolder, ...args]
        : args;
      const child = spawnNativeHost(this.sidecarPath, hostArgs, spawnOptions, "runtime");
      child.unref();
      state.child = child;
      this.attachChildListeners(state);
      return readStartupConnection(child, sessionId, this.sidecarPath);
    });
    void state.startup.catch(() => {});
    return handle;
  }

  reconnect(info: RuntimeSessionReconnectInfo, prepared?: PreparedSessionAttachment): RuntimeSessionHandle {
    assertBackendProtocolVersion(info.protocolVersion);
    if (!isSessionRegistryIdentity(info)) throw new Error("Session authentication identity unavailable.");
    if (prepared && (prepared.info.sessionId !== info.sessionId || prepared.info.pid !== info.pid ||
        prepared.info.protocolVersion !== info.protocolVersion)) {
      prepared.credential.fill(0);
      prepared.release();
      throw new BackendAuthenticationError("Session connection identity mismatch");
    }
    const handle: RuntimeSessionHandle = {
      sessionId: info.sessionId,
    };

    this.sessionStates.set(handle, {
      capabilities: new Set<BackendCapability>(),
      hostConnected: false,
      nextRequestId: 0,
      pendingParseRequests: new Map(),
      pendingMemberRequests: new Map(),
      childListenersAttached: false,
      reconnectInfo: { sessionId: info.sessionId, pid: info.pid, port: info.port, protocolVersion: info.protocolVersion },
      preparedConnection: prepared ? { ...prepared, credential: Buffer.from(prepared.credential) } : undefined,
      socketCarry: Buffer.alloc(0),
      explicitClose: false,
      attachGeneration: 0,
    });

    return handle;
  }

  attach(session: RuntimeSessionHandle, handlers: RuntimeBackendHandlers): void {
    const state = this.getOrCreateState(session);
    state.explicitClose = false;
    state.handlers = handlers;
    state.attachGeneration += 1;
    const generation = state.attachGeneration;

    if (state.socket && !state.socket.destroyed) {
      state.socket.destroy();
    }
    state.socket = undefined;
    state.hostConnected = false;

    this.attachChildListeners(state);

    void this.attachSocket(state, generation);
  }

  private attachChildListeners(state: BackendSessionState): void {
    if (state.child && !state.childListenersAttached) {
      state.childListenersAttached = true;
      state.child.stderr?.on("data", (chunk: Buffer | string) => {
        const text = Buffer.isBuffer(chunk) ? chunk.toString("utf8") : chunk;
        state.handlers?.onStderr?.(text);
      });

      state.child.on("exit", (code) => {
        if (process.platform === "win32" && code === 0) return;
        if (
          isRuntimeSessionPid(state.reconnectInfo.pid) &&
          isRuntimeSessionPidAlive(state.reconnectInfo.pid)
        ) {
          return;
        }
        // Retire any socket-close check waiting for this process-exit event.
        state.attachGeneration += 1;
        state.initialCredential?.fill(0);
        state.initialCredential = undefined;
        if (state.socket && !state.socket.destroyed) {
          state.socket.destroy();
        }
        state.socket = undefined;
        state.hostConnected = false;
        this.resolvePendingParseRequests(state, 1);
        this.resolvePendingMemberRequests(state);
        state.handlers?.onExit?.(code ?? 0);
      });

      state.child.on("error", (error) => {
        // Startup rejection is delivered once by attachSocket. Process creation
        // failure must retain its category and must not also notify here.
        if (state.child?.pid === undefined && nativeHostLaunchFailure(this.sidecarPath)) return;
        if (state.socket && !state.socket.destroyed) {
          state.socket.destroy();
        }
        state.socket = undefined;
        state.hostConnected = false;
        this.resolvePendingParseRequests(state, 1);
        this.resolvePendingMemberRequests(state);
        state.handlers?.onError?.(error instanceof Error ? error : new Error(String(error)));
      });
    }
  }

  detach(session: RuntimeSessionHandle): void {
    const state = this.sessionStates.get(session);
    if (!state) {
      return;
    }

    state.pendingConnect?.abort();
    state.preparedConnection?.credential.fill(0);
    state.preparedConnection?.release();
    state.preparedConnection = undefined;
    state.initialCredential?.fill(0);
    state.initialCredential = undefined;
    state.attachGeneration += 1;
    state.handlers = undefined;
    state.hostConnected = false;
    state.socketCarry = Buffer.alloc(0);
    this.resolvePendingParseRequests(state, 1);
    this.resolvePendingMemberRequests(state);
    state.socket?.destroy();
    state.socket = undefined;
  }

  canUseSessionCommands(session: RuntimeSessionHandle | null): boolean {
    if (!session) {
      return false;
    }
    const state = this.sessionStates.get(session);
    if (!state) {
      return false;
    }
    return (
      state.hostConnected &&
      state.capabilities.has("session-control")
    );
  }

  hasCapability(session: RuntimeSessionHandle | null, capability: BackendCapability): boolean {
    if (!session) {
      return false;
    }
    const state = this.sessionStates.get(session);
    if (!state || !state.hostConnected) {
      return false;
    }
    return state.capabilities.has(capability);
  }

  sendSessionCommand(session: RuntimeSessionHandle | null, command: RuntimeSessionCommand): boolean {
    if (!session) {
      return false;
    }
    const state = this.sessionStates.get(session);
    if (!state || !state.hostConnected || !state.capabilities.has("session-control")) {
      return false;
    }

    try {
      switch (command.type) {
      case "submit":
        if (!state.capabilities.has("top-level-submit")) {
          return false;
        }
        this.resolvePendingMemberRequests(state);
        return this.writeFrame(state, encodeSubmitFrame(command.code));
      case "interrupt":
        return this.writeFrame(state, encodeInterruptFrame());
      case "reply-input":
        if (!state.capabilities.has("nested-input")) {
          return false;
        }
        return this.writeFrame(state, encodeReplyInputFrame(command.text));
      case "set-width":
        if (!state.capabilities.has("set-width")) {
          return false;
        }
        return this.writeFrame(state, encodeSetWidthFrame(command.columns));
      case "dialog-result":
        return this.writeFrame(state, encodeDialogResultFrame(command.result));
      default:
        return false;
      }
    } catch (error) {
      if (!(error instanceof BackendFrameSizeError)) throw error;
      state.handlers?.onStderr?.(`${error.message}\n`);
      return false;
    }
  }

  inspectMemberNames(
    session: RuntimeSessionHandle | null, query: MemberInspectionQuery
  ): Promise<MemberInspectionResult> | undefined {
    if (!session) return undefined;
    const state = this.sessionStates.get(session);
    if (!state?.hostConnected || !state.capabilities.has("member-inspection") ||
        ((query.target === "workspace" || query.target === "columns" ||
          query.target === "row-dollar" || query.target === "row-double-bracket") &&
          !state.capabilities.has("member-inspection-workspace")) ||
        (query.target === "source" && !state.capabilities.has("function-source")) ||
        (query.target === "source-value" && (!state.capabilities.has("function-source-value") ||
          !state.capabilities.has("member-inspection-search-path"))) ||
        (query.target === "arguments" && !state.capabilities.has("function-arguments")) ||
        (query.target === "binding" && !state.capabilities.has("member-inspection-search-path")) ||
        (query.utf8ByteEscapes && !state.capabilities.has("member-inspection-utf8-escapes")) ||
        state.pendingMemberRequests.size >= 16) return undefined;
    const searchPath = state.capabilities.has("member-inspection-search-path");
    const packageOwner = searchPath && state.capabilities.has("member-inspection-package-owner");
    if (query.target === "function-binding" && !packageOwner) return undefined;
    if (query.target === "dollar-class" && (!packageOwner || !state.capabilities.has("member-inspection-dollar-class"))) {
      query = { ...query, target: "$" };
    }
    return new Promise<MemberInspectionResult>(resolve => {
      const requestId = ++state.nextRequestId;
      const timeout = setTimeout(() => {
        const pending = state.pendingMemberRequests.get(requestId);
        if (!pending) return;
        state.pendingMemberRequests.delete(requestId);
        pending.resolve({ status: "unavailable" });
      }, MEMBER_NAMES_TIMEOUT_MS);
      state.pendingMemberRequests.set(requestId, { resolve, timeout });
      try {
        if (this.writeFrame(state, encodeMemberNamesRequestFrame(requestId, { ...query, searchPath, packageOwner }))) return;
      } catch {
        // Invalid paths must never reach the R backend.
      }
      state.pendingMemberRequests.delete(requestId);
      clearTimeout(timeout);
      resolve({ status: "unavailable" });
    }).then(result => !searchPath && (result.status === "missing" || result.status === "not-callable")
      ? { status: "unavailable" } : result);
  }

  requestParseStatus(session: RuntimeSessionHandle | null, code: string): Promise<number> | undefined {
    if (!session) {
      return undefined;
    }
    const state = this.sessionStates.get(session);
    if (!state || !state.hostConnected || !state.capabilities.has("parse-status")) {
      return undefined;
    }
    // Parsing is advisory; do not allocate/send a frame that Rust will reject.
    if (Buffer.byteLength(code, "utf8") > MAX_BACKEND_FRAME_BYTES) {
      return Promise.resolve(1);
    }

    return new Promise<number>((resolve, reject) => {
      let settled = false;
      const requestId = ++state.nextRequestId;
      const timeout = setTimeout(() => {
        const pending = state.pendingParseRequests.get(requestId);
        if (!pending) {
          return;
        }
        state.pendingParseRequests.delete(requestId);
        // reject() owns the settled flag; setting it here would leave the
        // promise pending forever and prevent the parser's local fallback.
        pending.reject(new Error("native parse-status request timed out"));
      }, PARSE_STATUS_TIMEOUT_MS);
      state.pendingParseRequests.set(requestId, {
        resolve: (status) => {
          if (settled) {
            return;
          }
          settled = true;
          clearTimeout(timeout);
          resolve(status);
        },
        reject: (error) => {
          if (settled) {
            return;
          }
          settled = true;
          clearTimeout(timeout);
          reject(error);
        },
        timeout,
      });
      const sent = this.writeFrame(state, encodeParseStatusRequestFrame(requestId, code));
      if (sent) {
        return;
      }
      const pending = state.pendingParseRequests.get(requestId);
      if (!pending) {
        return;
      }
      state.pendingParseRequests.delete(requestId);
      clearTimeout(pending.timeout);
      settled = true;
      resolve(1);
    });
  }

  close(session: RuntimeSessionHandle): void {
    const state = this.sessionStates.get(session);
    if (!state) {
      return;
    }
    state.pendingConnect?.abort();
    state.preparedConnection?.credential.fill(0);
    state.preparedConnection?.release();
    state.preparedConnection = undefined;
    state.initialCredential?.fill(0);
    state.initialCredential = undefined;
    state.explicitClose = true;
    const shutdownSent = this.writeFrame(state, encodeShutdownFrame(), true);
    if (shutdownSent) {
      return;
    }
    const reconnectInfo = state.reconnectInfo;
    if (
      typeof reconnectInfo.port === "number" &&
      Number.isFinite(reconnectInfo.port) &&
      reconnectInfo.port > 0
    ) {
      void this.shutdownDetachedSession(state).catch(() => {});
      return;
    }
    if (state.child && state.child.exitCode === null && state.child.signalCode === null) {
      try {
        state.child.kill();
      } catch {
      }
    }
  }

  isAlive(session: RuntimeSessionHandle | null): boolean {
    if (!session) {
      return false;
    }
    const state = this.sessionStates.get(session);
    if (!state || state.explicitClose) {
      return false;
    }
    if (isRuntimeSessionPid(state.reconnectInfo.pid)) {
      return isRuntimeSessionPidAlive(state.reconnectInfo.pid);
    }
    if (state.startup && process.platform === "win32" && state.child?.exitCode === 0) return true;
    if (state.child) {
      return (
        state.child.exitCode === null &&
        state.child.signalCode === null &&
        isRuntimeSessionPidAlive(state.child.pid)
      );
    }
    return Boolean(state.socket && !state.socket.destroyed) || state.attachGeneration > 0;
  }

  getPid(session: RuntimeSessionHandle | null): number | undefined {
    if (!session) {
      return undefined;
    }
    const state = this.sessionStates.get(session);
    if (!state) {
      return undefined;
    }
    if (isRuntimeSessionPidAlive(state.reconnectInfo.pid)) {
      return state.reconnectInfo.pid;
    }
    if (isRuntimeSessionPidAlive(state.child?.pid)) {
      return state.child?.pid;
    }
    return undefined;
  }

  getReconnectInfo(session: RuntimeSessionHandle | null): RuntimeSessionReconnectInfo | undefined {
    if (!session) {
      return undefined;
    }
    const state = this.sessionStates.get(session);
    if (!state || (!state.hostConnected && !state.reconnectReady) || state.capabilities.has("ephemeral-session")) {
      return undefined;
    }
    const { sessionId, port, pid, protocolVersion } = state.reconnectInfo;
    if (protocolVersion !== BACKEND_PROTOCOL_VERSION) return undefined;
    if (typeof port !== "number" || !Number.isFinite(port) || port <= 0) {
      return undefined;
    }
    if (isRuntimeSessionPid(pid) && !isRuntimeSessionPidAlive(pid)) {
      return undefined;
    }
    return {
      sessionId,
      port,
      pid,
      protocolVersion,
    };
  }

  private async attachSocket(
    state: BackendSessionState,
    generation: number
  ): Promise<void> {
    try {
      const socket = await this.connectSocketWithRetry(state, generation);
      if (state.attachGeneration !== generation || state.explicitClose) {
        socket.destroy();
        return;
      }

      state.socket = socket;
      state.socketCarry = Buffer.alloc(0);
      const stdoutDecoder = new StringDecoder("utf8");
      const stderrDecoder = new StringDecoder("utf8");

      socket.on("data", (chunk: Buffer) => {
        if (state.socket !== socket || state.attachGeneration !== generation) {
          return;
        }
        const parsed = parseBackendFrames(chunk, state.socketCarry);
        state.socketCarry = parsed.carry;

        if (parsed.error) {
          socket.destroy();
          state.handlers?.onError?.(new Error(parsed.error));
          return;
        }

        try {
          for (const event of parsed.events) {
            if (event.type === "backend-ready") assertBackendProtocolVersion(event.protocolVersion);
          }
        } catch (error) {
          state.hostConnected = false;
          socket.destroy();
          this.resolvePendingParseRequests(state, 1);
          this.resolvePendingMemberRequests(state);
          state.handlers?.onError?.(error as Error);
          return;
        }

        for (const outputChunk of parsed.output) {
          if (outputChunk.data.length === 0) {
            continue;
          }

          if (outputChunk.stream === "stderr") {
            const text = stderrDecoder.write(outputChunk.data);
            if (text) state.handlers?.onStderr?.(text);
          } else {
            const text = stdoutDecoder.write(outputChunk.data);
            if (text) state.handlers?.onStdout?.(text);
          }
        }

        for (const event of parsed.events) {
          this.handleSessionControlEvent(state, event);
          state.handlers?.onControl?.(event);
        }
      });

      socket.on("error", (error) => {
        if (state.socket !== socket) {
          return;
        }
        this.resolvePendingParseRequests(state, 1);
        this.resolvePendingMemberRequests(state);
        if (state.hostConnected && isSocketDisconnectError(error)) {
          return;
        }
        state.handlers?.onError?.(error instanceof Error ? error : new Error(String(error)));
      });

      socket.on("close", () => {
        if (state.socket !== socket) {
          return;
        }
        const stdoutTail = stdoutDecoder.end();
        const stderrTail = stderrDecoder.end();
        if (stdoutTail) state.handlers?.onStdout?.(stdoutTail);
        if (stderrTail) state.handlers?.onStderr?.(stderrTail);
        const wasHostConnected = state.hostConnected;
        state.socket = undefined;
        state.hostConnected = false;
        this.resolvePendingParseRequests(state, 1);
        this.resolvePendingMemberRequests(state);
        if (!state.explicitClose && wasHostConnected) {
          const report = () => {
            if (state.attachGeneration !== generation || state.explicitClose || state.socket) return;
            if (!state.capabilities.has("ephemeral-session") && isRuntimeSessionPidAlive(state.reconnectInfo.pid)) {
              state.handlers?.onError?.(new Error("The R runtime connection was lost. The R process is still running."));
            } else state.handlers?.onExit?.(0);
          };
          // Normal process exit can close TCP just before its exit event arrives.
          if (isRuntimeSessionPidAlive(state.reconnectInfo.pid)) setTimeout(report, RECONNECT_RETRY_MS);
          else report();
        }
      });
      socket.resume();
    } catch (error) {
      if (state.attachGeneration !== generation || state.explicitClose) {
        return;
      }
      state.handlers?.onError?.(error instanceof Error ? error : new Error(String(error)));
    } finally {
      state.preparedConnection?.credential.fill(0);
      state.preparedConnection?.release();
      state.preparedConnection = undefined;
      if (state.attachGeneration === generation) {
        state.initialCredential?.fill(0);
        state.initialCredential = undefined;
      }
    }
  }

  private async resolveReconnectInfo(state: BackendSessionState, startup?: RuntimeStartup, deadline?: number): Promise<RuntimeSessionReconnectInfo> {
    if (startup) {
      state.reconnectInfo = startup.runtime;
      if (!startup.persistent) {
        assertBackendProtocolVersion(startup.runtime.protocolVersion);
        return startup.runtime;
      }
      // The first authenticated client enables unlimited reconnect lifetime.
      // Register discovery first, while the host still has its startup deadline.
      if (state.registerRuntime) {
        assertBackendProtocolVersion(startup.runtime.protocolVersion);
        const connection = await state.registerRuntime(startup.runtime, deadline);
        state.registerRuntime = undefined;
        if (connection) { assertBackendProtocolVersion(connection.protocolVersion); return connection; }
      }
    }
    if (process.platform === "win32" && startup && deadline && isSessionRegistryIdentity(startup.runtime)) {
      return new WindowsRuntimeSelection(this.sidecarPath, "attach").startup(startup.runtime, deadline, state.pendingConnect?.signal);
    }
    const info = await readSessionConnection(state.reconnectInfo.sessionId, state.reconnectInfo.pid, state.pendingConnect?.signal);
    assertBackendProtocolVersion(info.protocolVersion);
    return info;
  }

  private async connectSocket(info: RuntimeSessionReconnectInfo, initial?: Buffer, cancelled: () => boolean = () => false, signal?: AbortSignal): Promise<net.Socket> {
    let token = initial;
    try {
      if (!token) {
        if (!isSessionRegistryIdentity(info)) throw new BackendAuthenticationError("Session authentication identity unavailable.");
        try { token = await readSessionCredential(info, signal); }
        catch (error) {
          if (error instanceof SessionFailure) throw error;
          if (error instanceof BackendAuthenticationError && !error.retryable) throw error;
          throw new BackendAuthenticationError("Runtime credentials temporarily unavailable. Try reattaching again.", true);
        }
      }
      if (cancelled()) throw new BackendAuthenticationError("Backend reconnect was cancelled.");
      const socket = net.createConnection({ host: "127.0.0.1", port: info.port });
      const abort = () => socket.destroy();
      signal?.addEventListener("abort", abort, { once: true });
      try { return await authenticateBackendSocket(socket, token); }
      finally { signal?.removeEventListener("abort", abort); }
    } finally { token?.fill(0); }
  }

  private async connectSocketWithRetry(state: BackendSessionState, generation: number): Promise<net.Socket> {
    state.pendingConnect?.abort();
    const controller = new AbortController();
    state.pendingConnect = controller;
    const cancelled = () => state.attachGeneration !== generation || state.explicitClose || controller.signal.aborted;
    let access = state.preparedConnection;
    state.preparedConnection = undefined;
    try {
      if (cancelled()) throw new Error("Backend reconnect was cancelled.");
      const startup = state.startup && await state.startup;
      if (cancelled()) throw new Error("Backend reconnect was cancelled.");
      if (!startup && process.platform === "win32" && !access) {
        if (!isSessionRegistryIdentity(state.reconnectInfo)) throw new BackendAuthenticationError("Invalid session identity");
        access = await new WindowsRuntimeSelection(this.sidecarPath, "attach").prepare(state.reconnectInfo, controller.signal);
      }
      if (access?.signal?.aborted) throw new Error("Backend reconnect was cancelled.");
      return await this.connectAttempts(state, startup, access, () => cancelled() || !!access?.signal?.aborted);
    } finally {
      if (state.pendingConnect === controller) state.pendingConnect = undefined;
      access?.credential.fill(0);
      access?.release();
    }
  }

  private async connectAttempts(state: BackendSessionState, startup: RuntimeStartup | undefined,
    access: PreparedSessionAttachment | undefined, cancelled: () => boolean): Promise<net.Socket> {
    const deadline = access?.deadline ??
      (process.platform === "win32" && startup?.persistent !== false ? Date.now() + WINDOWS_BROKER_BUDGET_MS : undefined);
    let registered: RuntimeSessionReconnectInfo | undefined;
    for (let attempt = access?.attempt ?? 1; ; attempt++) {
      let prepared: RuntimeAccess | undefined;
      try {
        if (cancelled()) throw new Error("Backend reconnect was cancelled.");
        if (access) prepared = attempt === access.attempt ? access : await access.retry();
        const info = prepared?.info ?? registered ?? await this.resolveReconnectInfo(state, startup, deadline);
        if (process.platform === "win32" && startup) registered = info;
        assertBackendProtocolVersion(info.protocolVersion);
        if (cancelled()) throw new Error("Backend reconnect was cancelled.");
        state.reconnectInfo = info;
        // On Windows, the spawned child may be only a launcher. It exits after
        // the real detached host supplies its identity through the startup pipe.
        // A launcher exit is not fatal while that runtime PID is alive.
        const liveDetachedPid =
          isRuntimeSessionPid(info.pid) &&
          info.pid !== state.child?.pid &&
          isRuntimeSessionPidAlive(info.pid);

        if (state.child && state.child.exitCode !== null && !liveDetachedPid) {
          throw new Error(`R backend exited with code ${state.child.exitCode}`);
        }
        if (state.child && state.child.signalCode !== null && !liveDetachedPid) {
          throw new Error(`R backend exited with signal ${state.child.signalCode}`);
        }
        if (state.child && !liveDetachedPid && !isRuntimeSessionPidAlive(state.child.pid)) {
          throw new Error(`R backend process ${state.child.pid} is no longer running`);
        }
        if (!state.child && isRuntimeSessionPid(info.pid) && !isRuntimeSessionPidAlive(info.pid)) {
          throw new Error(`R backend process ${info.pid} is no longer running`);
        }
        const initial = prepared?.credential ?? (state.initialCredential && Buffer.from(state.initialCredential));
        const signal = access?.signal ?? state.pendingConnect?.signal;
        const socket = await this.waitForRuntimeState(await this.connectSocket(info, initial, cancelled, signal), info.pid, signal);
        if (cancelled()) {
          socket.destroy();
          throw new Error("Backend reconnect was cancelled.");
        }
        state.startup = undefined;
        return socket;
      } catch (error) {
        if (cancelled()) throw new Error("Backend reconnect was cancelled.");
        if (process.platform === "win32" && startup && !registered) throw error;
        if ((error instanceof SessionFailure && !error.runtimeRetryable) || error instanceof BackendProtocolVersionError ||
            (error instanceof BackendAuthenticationError && !error.retryable) || attempt >= MAX_CONNECTION_ATTEMPTS ||
            (deadline !== undefined && Date.now() + RECONNECT_RETRY_MS >= deadline)) throw error;
      } finally { prepared?.credential.fill(0); }
      await new Promise(resolve => setTimeout(resolve, RECONNECT_RETRY_MS));
    }
  }

  private waitForRuntimeState(socket: net.Socket, expectedPid?: number, signal?: AbortSignal): Promise<net.Socket> {
    return new Promise((resolve, reject) => {
      const chunks: Buffer[] = [];
      let size = 0, carry: Buffer = Buffer.alloc(0), versionReady = false, connected = false, settled = false;
      const finish = (error?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener("abort", abort);
        socket.off("data", receive); socket.off("error", fail); socket.off("close", closed);
        if (error) { socket.destroy(); reject(error); }
        else { socket.pause(); socket.unshift(Buffer.concat(chunks)); resolve(socket); }
      };
      const fail = (error: Error) => finish(error);
      const closed = () => finish(new BackendAuthenticationError("Runtime closed before sending its session state.", true));
      const timer = setTimeout(() => finish(new BackendAuthenticationError("Runtime session-state confirmation timed out.", true)), 3000);
      const receive = (chunk: Buffer) => {
        size += chunk.length;
        if (size > 2 * MAX_BACKEND_FRAME_BYTES) return finish(new BackendAuthenticationError("Runtime greeting exceeds the size limit."));
        chunks.push(chunk);
        const parsed = parseBackendFrames(chunk, carry);
        carry = parsed.carry;
        if (parsed.error) return finish(new BackendAuthenticationError(parsed.error));
        try {
          for (const event of parsed.events) {
            if (event.type === "backend-ready") { assertBackendProtocolVersion(event.protocolVersion); versionReady = true; }
            if (event.type === "host-connected") {
              if (!versionReady) throw new BackendAuthenticationError("Runtime connection preceded protocol validation.");
              connected = true;
            }
            if (event.type === "session-state") {
              if (!connected || (expectedPid !== undefined && event.pid !== expectedPid)) {
                throw new BackendAuthenticationError("Runtime session identity mismatch.");
              }
              finish(); return;
            }
          }
        } catch (error) { finish(error instanceof Error ? error : new Error(String(error))); }
      };
      const abort = () => finish(new BackendAuthenticationError("Backend reconnect was cancelled."));
      if (signal?.aborted) return abort();
      signal?.addEventListener("abort", abort, { once: true });
      socket.on("data", receive); socket.once("error", fail); socket.once("close", closed);
      socket.resume();
    });
  }

  private writeFrame(state: BackendSessionState, frame: Buffer, closing: boolean = false): boolean {
    if ((!closing && state.explicitClose) || !state.socket || state.socket.destroyed) {
      return false;
    }
    try {
      state.socket.write(frame);
      if (closing) {
        state.socket.end();
      }
      return true;
    } catch {
      return false;
    }
  }

  private getOrCreateState(session: RuntimeSessionHandle): BackendSessionState {
    const existing = this.sessionStates.get(session);
    if (existing) {
      return existing;
    }
    const created: BackendSessionState = {
      capabilities: new Set<BackendCapability>(),
      hostConnected: false,
      nextRequestId: 0,
      pendingParseRequests: new Map(),
      pendingMemberRequests: new Map(),
      childListenersAttached: false,
      reconnectInfo: { sessionId: session.sessionId },
      socketCarry: Buffer.alloc(0),
      explicitClose: false,
      attachGeneration: 0,
    };
    this.sessionStates.set(session, created);
    return created;
  }

  private handleSessionControlEvent(
    state: BackendSessionState,
    event: BackendControlEvent
  ): void {
    switch (event.type) {
      case "backend-ready":
        state.capabilities = new Set<BackendCapability>(event.capabilities);
        return;
      case "host-connected":
        state.hostConnected = true;
        state.reconnectReady = true;
        for (const capability of event.capabilities) {
          state.capabilities.add(capability);
        }
        return;
      case "session-state":
        if (typeof event.pid === "number" && Number.isFinite(event.pid) && event.pid > 0) {
          state.reconnectInfo.pid = event.pid;
        }
        return;
      case "member-names-result": {
        const pending = state.pendingMemberRequests.get(event.requestId);
        if (!pending) return;
        state.pendingMemberRequests.delete(event.requestId);
        clearTimeout(pending.timeout);
        pending.resolve(event.result);
        return;
      }
      case "parse-status-result": {
        const pending = state.pendingParseRequests.get(event.requestId);
        if (!pending) {
          return;
        }
        state.pendingParseRequests.delete(event.requestId);
        clearTimeout(pending.timeout);
        pending.resolve(event.status);
        return;
      }
      default:
        return;
    }
  }

  private resolvePendingMemberRequests(state: BackendSessionState): void {
    for (const pending of state.pendingMemberRequests.values()) {
      clearTimeout(pending.timeout);
      pending.resolve({ status: "unavailable" });
    }
    state.pendingMemberRequests.clear();
  }

  private resolvePendingParseRequests(state: BackendSessionState, status: number): void {
    for (const pending of state.pendingParseRequests.values()) {
      clearTimeout(pending.timeout);
      pending.resolve(status);
    }
    state.pendingParseRequests.clear();
  }

  async closeAndWait(session: RuntimeSessionHandle, selection?: WindowsRuntimeSelection): Promise<void> {
    const state = this.sessionStates.get(session);
    if (!state) throw new Error("Runtime identity unavailable; the session record has been kept.");
    const startup = state.startup;
    // Shutdown takes over the launch credential from the pending attachment.
    // Its late registration result must neither disconnect the console nor erase the credential.
    if (state.initialCredential) state.attachGeneration++;
    let startupAccess: RuntimeAccess | undefined;
    let pid = state.reconnectInfo.pid;
    state.explicitClose = true;
    state.pendingConnect?.abort();
    state.preparedConnection?.credential.fill(0);
    state.preparedConnection?.release();
    state.preparedConnection = undefined;
    try {
      // A queued launch checks explicitClose before spawning. A spawned Windows
      // launcher publishes the real embedded R PID through the startup pipe.
      if (startup && !state.child) return;
      if (startup) state.reconnectInfo = (await startup).runtime;
      pid = state.reconnectInfo.pid;
      if (!isRuntimeSessionPid(pid)) throw new Error("Runtime identity unavailable; the session record has been kept.");
      if (!isRuntimeSessionPidAlive(pid)) return;
      if (state.initialCredential && isSessionConnectionInfo(state.reconnectInfo)) {
        startupAccess = { info: state.reconnectInfo, credential: state.initialCredential };
      }
      if (state.socket && !state.socket.destroyed) {
        // Delivery may be uncertain. Never send a second shutdown on a new connection.
        if (!this.writeFrame(state, encodeShutdownFrame(), true)) throw new Error("Could not confirm runtime shutdown.");
      } else {
        await this.shutdownDetachedSession(state, selection, startupAccess);
      }
      const deadline = Date.now() + 5000;
      while (isRuntimeSessionPidAlive(pid)) {
        if (Date.now() >= deadline) throw new Error("R is still running after shutdown; the session record has been kept.");
        await new Promise(resolve => setTimeout(resolve, 50));
      }
    } catch (error) {
      if (!isRuntimeSessionPidAlive(pid)) return;
      state.explicitClose = false;
      if (!startupAccess && (!state.socket || state.socket.destroyed)) {
        state.handlers?.onError?.(error instanceof Error ? error : new Error(String(error)));
      }
      throw error;
    } finally {
      if (!startupAccess || state.explicitClose) {
        state.initialCredential?.fill(0);
        state.initialCredential = undefined;
      }
    }
  }

  private async shutdownDetachedSession(state: BackendSessionState, selection?: WindowsRuntimeSelection,
    startup?: RuntimeAccess): Promise<void> {
    let prepared: RuntimeAccess | undefined;
    let socket: net.Socket;
    try {
      if (!startup && process.platform === "win32") {
        if (!isSessionRegistryIdentity(state.reconnectInfo)) throw new BackendAuthenticationError("Invalid session identity");
        prepared = await (selection ?? new WindowsRuntimeSelection(this.sidecarPath, "shutdown")).prepare(state.reconnectInfo);
      }
      const info = startup?.info ?? prepared?.info ?? await readSessionConnection(state.reconnectInfo.sessionId, state.reconnectInfo.pid);
      assertBackendProtocolVersion(info.protocolVersion);
      socket = await this.connectSocket(info, startup ? Buffer.from(startup.credential) : prepared?.credential);
    } finally { prepared?.credential.fill(0); }
    try {
      await new Promise<void>(resolve => {
        socket.once("error", () => resolve());
        socket.once("close", () => resolve());
        socket.setTimeout(2000, () => { socket.destroy(); resolve(); });
        socket.end(encodeShutdownFrame());
      });
    } finally { socket.destroy(); }
  }
}

function getRustSidecarExecutableName(): string {
  return process.platform === "win32" ? "R_CONSOLE_HOST.exe" : "R_CONSOLE_HOST";
}

export function getBundledRustSidecarPath(extensionPath: string): string {
  const exeName = getRustSidecarExecutableName();
  return path.join(extensionPath, "bundled", "bin", exeName);
}

export function resolveRustSidecarPath(extensionPath: string): string | undefined {
  const bundledPath = getBundledRustSidecarPath(extensionPath);
  return fs.existsSync(bundledPath) ? bundledPath : undefined;
}

function isRuntimeSessionPid(pid: number | undefined): pid is number {
  return typeof pid === "number" && Number.isFinite(pid) && pid > 0;
}

function isRuntimeSessionPidAlive(pid: number | undefined): boolean {
  if (!isRuntimeSessionPid(pid)) {
    return true;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

function isSocketDisconnectError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code === "ECONNRESET" || code === "EPIPE";
}

function readStartupConnection(child: ChildProcess, sessionId: string, executable: string): Promise<RuntimeStartup> {
  const pending = new Promise<RuntimeStartup>((resolve, reject) => {
    let bytes = "", settled = false;
    const finish = (error?: Error, value?: RuntimeStartup) => {
      if (settled) return;
      settled = true; clearTimeout(timer);
      child.stdout?.off("data", receive);
      child.stdout?.resume();
      if (error) reject(error); else resolve(value!);
    };
    const timer = setTimeout(() => finish(new Error("Timed out waiting for runtime connection information")), STARTUP_TIMEOUT_MS);
    const receive = (chunk: Buffer) => {
      bytes += chunk.toString("utf8");
      if (bytes.length > 4096) return finish(new Error("Invalid runtime startup response"));
      if (!bytes.includes("\n")) return;
      try {
        const value = JSON.parse(bytes.trim());
        if (value.error === "external-math-location") {
          return finish(new Error("Set r.console.externalMathLibraryFolder to a trusted local folder. " +
            "The folder and both DLLs must be on accessible local drives. Network drives are unsupported."));
        }
        if (value.error === "external-math-files") {
          return finish(new Error("Check that r.console.externalMathLibraryFolder contains accessible local copies of Rblas.dll and Rlapack.dll."));
        }
        if (value.error === "external-math-conflict") {
          return finish(new Error("Choose a dedicated r.console.externalMathLibraryFolder without R.dll, Rgraphapp.dll or Riconv.dll."));
        }
        if (value.error === "external-math") {
          return finish(new Error("Could not load the external math library. Check that Rblas.dll and Rlapack.dll " +
            "are compatible with R and that all required dependencies are in the configured folder."));
        }
        if (typeof value.persistent !== "boolean" || !isSessionConnectionInfo(value.runtime) || value.runtime.sessionId !== sessionId) throw new Error();
        finish(undefined, value);
      } catch { finish(new Error("Invalid runtime startup response")); }
    };
    child.stdout?.on("data", receive);
    child.stdout?.once("end", () => finish(new Error("Runtime exited before connection information was available")));
    child.once("error", error => finish((child.pid === undefined && nativeHostLaunchFailure(executable)) || error));
  });
  void pending.catch(() => {});
  return pending;
}
