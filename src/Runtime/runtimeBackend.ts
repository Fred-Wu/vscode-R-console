import { readSessionCredential, readSessionConnection, isSessionConnectionInfo, isSessionRegistryIdentity } from "./sessionRegistryKey";
import { randomBytes, randomUUID } from "crypto";
import { authenticateBackendSocket, BackendAuthenticationError } from "./backendAuthentication";
import { ChildProcess, spawn, SpawnOptions } from "child_process";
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

type RuntimeBackendStartOptions = Pick<SpawnOptions, "cwd" | "env">;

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
  startup?: Promise<{ persistent: boolean; runtime: RuntimeSessionReconnectInfo }>;
  initialCredential?: Buffer;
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
const RECONNECT_SOCKET_RETRY_MS = 100;
const RECONNECT_ATTEMPT_TIMEOUT_MS = 5000;

export interface RuntimeBackend {
  start(args: string[], options: RuntimeBackendStartOptions): RuntimeSessionHandle;
  reconnect(info: RuntimeSessionReconnectInfo): RuntimeSessionHandle;
  attach(session: RuntimeSessionHandle, handlers: RuntimeBackendHandlers): void;
  detach(session: RuntimeSessionHandle): void;
  hasCapability(session: RuntimeSessionHandle | null, capability: BackendCapability): boolean;
  canUseSessionCommands(session: RuntimeSessionHandle | null): boolean;
  sendSessionCommand(session: RuntimeSessionHandle | null, command: RuntimeSessionCommand): boolean;
  requestParseStatus(session: RuntimeSessionHandle | null, code: string): Promise<number> | undefined;
  inspectMemberNames(session: RuntimeSessionHandle | null, query: MemberInspectionQuery): Promise<MemberInspectionResult> | undefined;
  close(session: RuntimeSessionHandle): void;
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

    const child = spawn(this.sidecarPath, args, spawnOptions);
    child.unref();
    const handle: RuntimeSessionHandle = {
      sessionId,
    };

    this.sessionStates.set(handle, {
      capabilities: new Set<BackendCapability>(),
      hostConnected: false,
      nextRequestId: 0,
      pendingParseRequests: new Map(),
      pendingMemberRequests: new Map(),
      child,
      childListenersAttached: false,
      startup: readStartupConnection(child, sessionId),
      initialCredential: Buffer.from(authToken, "ascii"),
      reconnectInfo: { sessionId },
      socketCarry: Buffer.alloc(0),
      explicitClose: false,
      attachGeneration: 0,
    });

    return handle;
  }

  reconnect(info: RuntimeSessionReconnectInfo): RuntimeSessionHandle {
    assertBackendProtocolVersion(info.protocolVersion);
    if (!isSessionRegistryIdentity(info)) throw new Error("Session authentication identity unavailable.");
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

    if (state.child && !state.childListenersAttached) {
      state.childListenersAttached = true;
      state.child.stderr?.on("data", (chunk: Buffer | string) => {
        const text = Buffer.isBuffer(chunk) ? chunk.toString("utf8") : chunk;
        state.handlers?.onStderr?.(text);
      });

      state.child.on("exit", (code) => {
        if (process.platform === "win32" && code === 0) return;
        if (
          !state.explicitClose &&
          isRuntimeSessionPid(state.reconnectInfo.pid) &&
          isRuntimeSessionPidAlive(state.reconnectInfo.pid)
        ) {
          return;
        }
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

    void this.attachSocket(state, generation);
  }

  detach(session: RuntimeSessionHandle): void {
    const state = this.sessionStates.get(session);
    if (!state) {
      return;
    }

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
        (query.target === "source" && !state.capabilities.has("function-source")) ||
        (query.target === "source-value" && (!state.capabilities.has("function-source-value") ||
          !state.capabilities.has("member-inspection-search-path"))) ||
        (query.target === "arguments" && !state.capabilities.has("function-arguments")) ||
        (query.target === "binding" && !state.capabilities.has("member-inspection-search-path")) ||
        (query.utf8ByteEscapes && !state.capabilities.has("member-inspection-utf8-escapes")) ||
        state.pendingMemberRequests.size >= 16) return undefined;
    const searchPath = state.capabilities.has("member-inspection-search-path");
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
        if (this.writeFrame(state, encodeMemberNamesRequestFrame(requestId, { ...query, searchPath }))) return;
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
      void this.shutdownDetachedSession(state);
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
    if (!state || !state.hostConnected || state.capabilities.has("ephemeral-session")) {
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
      const deadline = Date.now() + (state.startup ? INITIAL_CONNECT_GRACE_MS : RECONNECT_ATTEMPT_TIMEOUT_MS);
      const info = await this.resolveReconnectInfo(state, deadline, generation);
      if (state.attachGeneration !== generation || state.explicitClose) {
        return;
      }

      state.reconnectInfo = { ...state.reconnectInfo, ...info };

      const socket = await this.connectSocketWithRetry(state, info, generation, deadline);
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
          state.handlers?.onExit?.(0);
        }
      });
      socket.resume();
    } catch (error) {
      if (state.attachGeneration !== generation || state.explicitClose) {
        return;
      }
      state.handlers?.onError?.(error instanceof Error ? error : new Error(String(error)));
    } finally {
      state.initialCredential?.fill(0);
      state.initialCredential = undefined;
    }
  }

  private async resolveReconnectInfo(state: BackendSessionState, deadline = Date.now() + RECONNECT_ATTEMPT_TIMEOUT_MS,
    generation = state.attachGeneration): Promise<RuntimeSessionReconnectInfo> {
    if (state.startup) {
      const startup = await state.startup;
      state.reconnectInfo = startup.runtime;
      if (!startup.persistent) {
        assertBackendProtocolVersion(startup.runtime.protocolVersion);
        return startup.runtime;
      }
    }
    while (true) {
      if (state.explicitClose || state.attachGeneration !== generation) throw new Error("Backend reconnect was cancelled.");
      let info: RuntimeSessionReconnectInfo;
      try { info = await readSessionConnection(state.reconnectInfo.sessionId, this.sidecarPath, state.reconnectInfo.pid); }
      catch (error) {
        if (Date.now() >= deadline || !isRuntimeSessionPidAlive(state.reconnectInfo.pid)) throw error;
        await new Promise(resolve => setTimeout(resolve, RECONNECT_SOCKET_RETRY_MS));
        continue;
      }
      assertBackendProtocolVersion(info.protocolVersion);
      return info;
    }
  }

  private async connectSocket(info: RuntimeSessionReconnectInfo, initial?: Buffer, cancelled: () => boolean = () => false): Promise<net.Socket> {
    let token = initial;
    try {
      if (!token) {
        if (!isSessionRegistryIdentity(info)) throw new BackendAuthenticationError("Session authentication identity unavailable.");
        try { token = await readSessionCredential(info, this.sidecarPath); }
        catch { throw new BackendAuthenticationError("Runtime credentials temporarily unavailable. Try reattaching again.", true); }
      }
      if (cancelled()) throw new BackendAuthenticationError("Backend reconnect was cancelled.");
      const socket = net.createConnection({ host: "127.0.0.1", port: info.port });
      return await authenticateBackendSocket(socket, token);
    } finally { token?.fill(0); }
  }

  private async connectSocketWithRetry(
    state: BackendSessionState,
    info: RuntimeSessionReconnectInfo,
    generation: number,
    deadline = Date.now() + RECONNECT_ATTEMPT_TIMEOUT_MS
  ): Promise<net.Socket> {
    assertBackendProtocolVersion(info.protocolVersion);
    while (true) {
      if (state.attachGeneration !== generation || state.explicitClose) {
        throw new Error("backend reconnect was cancelled");
      }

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

      // Fail closed on legacy or missing credentials instead of retrying insecurely.
      const initial = state.initialCredential && Buffer.from(state.initialCredential);
      try {
        return await this.connectSocket(info, initial, () => state.attachGeneration !== generation || state.explicitClose);
      } catch (error) {
        // A wrong server or mismatched secret must not be retried indefinitely.
        if ((error instanceof BackendAuthenticationError && !error.retryable) || Date.now() >= deadline) throw error;
      }

      await new Promise((resolve) => setTimeout(resolve, RECONNECT_SOCKET_RETRY_MS));
    }
  }

  private writeFrame(state: BackendSessionState, frame: Buffer, closing: boolean = false): boolean {
    if (!state.socket || state.socket.destroyed) {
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

  private async shutdownDetachedSession(state: BackendSessionState): Promise<void> {
    const reconnectInfo = state.reconnectInfo;
    const port = reconnectInfo.port;
    if (typeof port !== "number" || !Number.isFinite(port) || port <= 0) {
      return;
    }

    if (reconnectInfo.protocolVersion !== BACKEND_PROTOCOL_VERSION) return;
    try {
      const info = await readSessionConnection(reconnectInfo.sessionId, this.sidecarPath, reconnectInfo.pid);
      const socket = await this.connectSocket(info);
      await new Promise<void>((resolve) => {
        socket.once("error", () => resolve());
        socket.once("close", () => resolve());
        socket.setTimeout(2000, () => socket.destroy());
        socket.end(encodeShutdownFrame());
      });
    } catch {
      // A mismatched peer must never receive the shutdown frame.
    }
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

function readStartupConnection(child: ChildProcess, sessionId: string): Promise<{ persistent: boolean; runtime: RuntimeSessionReconnectInfo }> {
  const pending = new Promise<{ persistent: boolean; runtime: RuntimeSessionReconnectInfo }>((resolve, reject) => {
    let bytes = "", settled = false;
    const finish = (error?: Error, value?: { persistent: boolean; runtime: RuntimeSessionReconnectInfo }) => {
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
        if (typeof value.persistent !== "boolean" || !isSessionConnectionInfo(value.runtime) || value.runtime.sessionId !== sessionId) throw new Error();
        finish(undefined, value);
      } catch { finish(new Error("Invalid runtime startup response")); }
    };
    child.stdout?.on("data", receive);
    child.stdout?.once("end", () => finish(new Error("Runtime exited before connection information was available")));
    child.once("error", error => finish(error));
  });
  void pending.catch(() => {});
  return pending;
}
