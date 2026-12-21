import { randomUUID } from "crypto";
import { isDeepStrictEqual } from "util";
import { PipeSecuritySelection, type PipeMember } from "../../sessions/windowsHelper";
import * as fs from "fs";
import * as net from "net";
import * as path from "path";
import * as os from "os";
import type { WorkspaceData } from "../types";
import { WorkspaceRefresh, type WorkspaceReader } from "../workspaceRefresh";

type SessProxyOptions = {
  upstreamPipePath: string;
  runtimeHostPath?: string;
  security?: PipeMember;
};

const MAX_SESS_LINE_BYTES = 16 * 1024 * 1024;
// Bound resources held by clients that have not sent an attach message.
// These guards do not apply to established session traffic or R execution.
const ATTACH_TIMEOUT_MS = 3000;
const MAX_PENDING_R_SOCKETS = 8;

async function setOwnerOnlyPermissions(filePath: string, runtimeHostPath?: string, security?: PipeMember): Promise<void> {
  if (process.platform === "win32") {
    if (!runtimeHostPath) throw new Error("R Console runtime host is required to secure the session pipe.");
    await (security ?? new PipeSecuritySelection().member()).secure(runtimeHostPath, filePath);
    return;
  }
  await fs.promises.chmod(filePath, 0o600);
}

export class SessProxy {
  private server: net.Server | undefined;
  private proxyPipePath: string | undefined;
  private socketDirectory: string | undefined;
  private rSocket: net.Socket | undefined;
  private upstreamSocket: net.Socket | undefined;
  private pendingRSockets = new Set<net.Socket>();
  private rBuffer = "";
  private upstreamBuffer = "";
  private readWorkspace: WorkspaceReader | undefined;
  private readonly refresh = new WorkspaceRefresh(
    () => this.rSocket && !this.rSocket.destroyed ? this.readWorkspace?.() : undefined,
    data => this.publishWorkspace(data)
  );
  private revision = 0;
  private workspaceData: WorkspaceData | undefined;
  private sessionId: string | undefined;
  private onWorkspaceData: ((data: WorkspaceData | undefined) => void) | undefined;
  private onConnectionChange: ((state: "attached" | "disconnected") => void) | undefined;

  constructor(private readonly options: SessProxyOptions) {}

  async start(): Promise<string> {
    this.dispose();
    const pipePath = process.platform === "win32"
      ? this.createPipePath()
      : path.join(await fs.promises.mkdtemp(path.join(os.tmpdir(), "vrc-")), "sess.sock");
    if (process.platform !== "win32") this.socketDirectory = path.dirname(pipePath);
    let permissionsReady = false;
    const startupSockets = new Set<net.Socket>();
    const server = net.createServer((socket) => {
      if (!permissionsReady) {
        // Do not exchange session data while the Windows DACL is being set.
        // Keep metadata-only helper handles alive until permission setup ends.
        socket.on("error", () => socket.destroy());
        if (startupSockets.size >= MAX_PENDING_R_SOCKETS) { socket.destroy(); return; }
        startupSockets.add(socket);
        socket.once("close", () => startupSockets.delete(socket));
        return;
      }
      this.acceptRSocket(socket);
    });
    this.server = server;
    try {
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(pipePath, () => {
          server.off("error", reject);
          resolve();
        });
      });
      await setOwnerOnlyPermissions(pipePath, this.options.runtimeHostPath, this.options.security);
      this.options.security = undefined;
      if (this.server !== server) throw new Error("Session proxy startup was cancelled.");
      permissionsReady = true;
      this.proxyPipePath = pipePath;
    } catch (error) {
      if (this.server === server) this.dispose();
      throw error;
    } finally {
      for (const socket of startupSockets) socket.destroy();
    }

    return pipePath;
  }

  dispose(): void {
    this.clearWorkspace();
    for (const socket of this.pendingRSockets) socket.destroy();
    this.pendingRSockets.clear();
    this.rSocket?.destroy();
    this.upstreamSocket?.destroy();
    this.rSocket = undefined;
    this.upstreamSocket = undefined;
    this.rBuffer = "";
    this.upstreamBuffer = "";
    this.sessionId = undefined;

    const server = this.server;
    this.server = undefined;
    if (server) {
      try {
        server.close();
      } catch {
      }
    }

    this.proxyPipePath = undefined;
    const directory = this.socketDirectory;
    this.socketDirectory = undefined;
    if (directory) void fs.promises.rm(directory, { recursive: true, force: true }).catch(() => undefined);
  }

  // The console's completion cache is independent of the session RPC stream.
  requestWorkspace(): Promise<WorkspaceData | undefined> {
    return this.refresh.request();
  }

  resumeWorkspace(): void {
    void this.refresh.resume();
  }

  private clearWorkspace(): void {
    this.refresh.reset();
    if (!this.workspaceData) return;
    this.workspaceData = undefined;
    this.onWorkspaceData?.(undefined);
  }

  private publishWorkspace(data: WorkspaceData | undefined): WorkspaceData | undefined {
    if (!this.rSocket || this.rSocket.destroyed || !this.readWorkspace) return this.workspaceData;
    if (!data) {
      // Keep the last symbol list, but a missed update invalidates cached
      // signatures and receiver metadata until a fresh snapshot arrives.
      if (!this.workspaceData || this.workspaceData.stale) return this.workspaceData;
      // Keep the revision so the lookup that displaced us can finish.
      this.workspaceData = { ...this.workspaceData, stale: true };
      this.onWorkspaceData?.(this.workspaceData);
      return this.workspaceData;
    }
    // Recovery alone must not invalidate an open completion list.
    if (this.workspaceData?.stale) {
      const { stale, ...snapshot } = this.workspaceData;
      this.workspaceData = snapshot;
    }
    const next = { ...data, revision: this.revision };
    if (!this.workspaceData || !isDeepStrictEqual(this.workspaceData, next)) {
      next.revision = ++this.revision;
      this.workspaceData = next;
    }
    this.onWorkspaceData?.(this.workspaceData);
    return this.workspaceData;
  }

  getWorkspaceData(): WorkspaceData | undefined {
    return this.workspaceData;
  }

  setWorkspaceDataListener(listener: ((data: WorkspaceData | undefined) => void) | undefined, reader?: WorkspaceReader): void {
    this.readWorkspace = reader;
    this.refresh.reset();
    this.onWorkspaceData = listener;
    if (listener && this.workspaceData) {
      listener(this.workspaceData);
    }
  }

  setConnectionListener(listener: ((state: "attached" | "disconnected") => void) | undefined): void {
    this.onConnectionChange = listener;
  }

  getPipePath(): string | undefined {
    return this.proxyPipePath;
  }

  isConnected(): boolean {
    return Boolean(
      this.rSocket &&
        !this.rSocket.destroyed &&
        this.upstreamSocket &&
        !this.upstreamSocket.destroyed
    );
  }

  getSessionId(): string | undefined {
    return this.sessionId;
  }

  private createPipePath(): string {
    const suffix = randomUUID().replace(/-/g, "").slice(0, 12);
    if (process.platform === "win32") {
      return `\\\\.\\pipe\\vscode-r-console-${suffix}`;
    }
    return path.join(os.tmpdir(), `vrc-${suffix}.sock`);
  }

  private acceptRSocket(socket: net.Socket): void {
    if (this.pendingRSockets.size >= MAX_PENDING_R_SOCKETS) {
      socket.destroy();
      return;
    }
    this.pendingRSockets.add(socket);
    socket.setEncoding("utf8");
    let parts: string[] = [];
    let lineBytes = 0;
    const cleanup = (): void => {
      clearTimeout(deadline);
      this.pendingRSockets.delete(socket);
      socket.off("data", receive);
      socket.off("error", reject);
      socket.off("close", reject);
    };
    const reject = (): void => {
      cleanup();
      socket.destroy();
    };
    const receive = (chunk: string): void => {
      let offset = 0;
      while (offset < chunk.length) {
        const end = chunk.indexOf("\n", offset);
        const part = chunk.slice(offset, end < 0 ? undefined : end);
        lineBytes += Buffer.byteLength(part, "utf8");
        if (lineBytes > MAX_SESS_LINE_BYTES) {
          reject();
          return;
        }
        parts.push(part);
        if (end < 0) return;
        const line = parts.join("");
        if (!line.trim()) {
          parts = [];
          lineBytes = 0;
          offset = end + 1;
          continue;
        }
        const message = parseJsonObject(line);
        const params = message?.params as Record<string, unknown> | undefined;
        if (message?.method !== "attach" || !params ||
            typeof params.session_id !== "string" || !params.session_id) {
          reject();
          return;
        }
        // A silent/read-only pipe client must not evict R or receive requests.
        // This is an admission check, not authentication: vscode-R still owns
        // attachment credentials and protocol validation.
        cleanup();
        this.attachRSocket(socket, `${line}\n${chunk.slice(end + 1)}`);
        return;
      }
    };
    const deadline = setTimeout(reject, ATTACH_TIMEOUT_MS);
    socket.on("data", receive);
    socket.on("error", reject);
    socket.on("close", reject);
  }

  private attachRSocket(socket: net.Socket, initialData: string): void {
    this.rSocket?.destroy();
    this.upstreamSocket?.destroy();
    // A new attach can replace an old R socket during sess recovery.
    this.sessionId = undefined;
    this.clearWorkspace();
    this.rSocket = socket;
    const upstream = net.createConnection({ path: this.options.upstreamPipePath });
    this.upstreamSocket = upstream;
    // Keep the decoder installed during admission: it may hold a partial
    // UTF-8 character from a message following attach in the same chunk.
    upstream.setEncoding("utf8");
    this.rBuffer = "";
    this.upstreamBuffer = "";

    socket.on("data", (chunk) => {
      if (this.rSocket !== socket) {
        return;
      }
      this.rBuffer = this.forwardLines(
        this.rBuffer,
        chunk,
        upstream,
        socket,
        (line) => this.handleRLine(line)
      );
    });
    upstream.on("data", (chunk) => {
      if (this.rSocket !== socket) {
        return;
      }
      this.upstreamBuffer = this.forwardLines(
        this.upstreamBuffer,
        chunk,
        socket,
        upstream
      );
    });
    upstream.on("drain", () => {
      if (this.rSocket !== socket || socket.destroyed || upstream.destroyed) return;
      this.rBuffer = this.forwardLines(this.rBuffer, "", upstream, socket, (line) => this.handleRLine(line));
      if (!upstream.writableNeedDrain && !upstream.destroyed) socket.resume();
    });
    socket.on("drain", () => {
      if (this.rSocket !== socket || socket.destroyed || upstream.destroyed) return;
      this.upstreamBuffer = this.forwardLines(this.upstreamBuffer, "", socket, upstream);
      if (!socket.writableNeedDrain && !socket.destroyed) upstream.resume();
    });

    const close = (): void => {
      if (this.rSocket !== socket) {
        return;
      }
      this.rSocket = undefined;
      this.upstreamSocket = undefined;
      this.rBuffer = "";
      this.upstreamBuffer = "";
      socket.destroy();
      upstream.destroy();
      const wasAttached = Boolean(this.sessionId);
      this.sessionId = undefined;
      this.clearWorkspace();
      if (wasAttached) { this.onConnectionChange?.("disconnected"); }
    };
    socket.on("close", close);
    socket.on("error", close);
    upstream.on("close", close);
    upstream.on("error", close);
    this.rBuffer = this.forwardLines("", initialData, upstream, socket, (line) => this.handleRLine(line));
  }

  private forwardLines(
    buffer: string,
    chunk: string | Buffer,
    target: net.Socket,
    source: net.Socket,
    observe?: (line: string) => void
  ): string {
    const combined = buffer + chunk.toString();
    const lines = combined.split("\n");
    const carry = lines.pop() ?? "";
    // A large batch of valid JSON-RPC messages is safe: bound each line,
    // not the entire socket chunk containing multiple completed messages.
    if ([...lines, carry].some((line) => Buffer.byteLength(line, "utf8") > MAX_SESS_LINE_BYTES)) {
      this.rSocket?.destroy();
      this.upstreamSocket?.destroy();
      return "";
    }
    let offset = 0;
    for (const rawLine of lines) {
      // Stop processing this batch as well as pausing future data events.
      // The drain handler forwards the untouched remainder before resuming reads.
      if (target.writableNeedDrain) {
        source.pause();
        return combined.slice(offset);
      }
      offset += rawLine.length + 1;
      if (!rawLine.trim()) continue;
      observe?.(rawLine);
      if (target.destroyed) return "";
      try {
        if (!target.write(`${rawLine}\n`)) source.pause();
      } catch {
        this.rSocket?.destroy();
        this.upstreamSocket?.destroy();
        return "";
      }
    }
    return carry;
  }

  private handleRLine(line: string): void {
    const message = parseJsonObject(line);
    if (!message) return;

    if (message.method === "attach") {
      const params = message.params;
      if (params && typeof params === "object" && !Array.isArray(params)) {
        const sessionId = (params as Record<string, unknown>).session_id;
        if (typeof sessionId === "string" && sessionId.length > 0) {
          this.sessionId = sessionId;
          this.onConnectionChange?.("attached");
        }
      }
    }
    if (message.method === "attach" || message.method === "workspace_updated") {
      void this.refresh.request(true);
    }
  }
}

function parseJsonObject(line: string): Record<string, unknown> | undefined {
  try {
    const value = JSON.parse(line);
    return value && typeof value === "object" && !Array.isArray(value)
      ? value as Record<string, unknown>
      : undefined;
  } catch {
    return undefined;
  }
}
