import { BackendAuthenticationError } from "../backend/backendAuthentication";
import * as fs from "fs";
import * as net from "net";
import * as os from "os";
import * as path from "path";
import { execFileSync } from "child_process";
import { execNativeHost, SessionFailure, sessionFailure, type SessionOperation } from "./sessionFailure";

export type SessionRegistryIdentity = { sessionId: string; pid: number };
export type SessionRegistryKeyReader = (identity: SessionRegistryIdentity) => Promise<Buffer>;
export class SessionScopeUnavailableError extends Error {}
export class SessionForeignUserError extends BackendAuthenticationError {}

export function classifyBrokerFailure(stderr: Buffer, operation: SessionOperation): Error | undefined {
  const diagnostic = stderr.toString("utf8");
  if (/session record is unavailable in this scope/.test(diagnostic)) return new SessionScopeUnavailableError();
  // The Windows verifier reports a vanished pipe as ERROR_FILE_NOT_FOUND.
  // This is a normal discovery exclusion only after successful process creation.
  if (/\(os error 2\)\s*$/.test(diagnostic)) return new SessionFailure(operation, "transport", "ENOENT");
  if (/session key pipe belongs to a different user/.test(diagnostic)) return new SessionForeignUserError("Session broker belongs to a different user");
  if (/session key pipe belongs to a different process|invalid session (key identity|broker response)|session record too large/.test(diagnostic)) {
    return new BackendAuthenticationError("Session key broker could not be authenticated");
  }
  if (/session key transfer timed out|\(os error (258|1460)\)\s*$/.test(diagnostic)) return new SessionFailure(operation, "timeout");
  if (/\(os error (109|232|233)\)\s*$/.test(diagnostic)) return new SessionFailure(operation, "transport", "EPIPE");
  if (/\(os error 231\)\s*$/.test(diagnostic)) return new SessionFailure(operation, "helper", "EBUSY");
}

export function isSessionRegistryIdentity(value: unknown): value is SessionRegistryIdentity {
  const item = value as SessionRegistryIdentity | undefined;
  return !!item && typeof item.sessionId === "string" &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(item.sessionId) &&
    Number.isSafeInteger(item.pid) && item.pid > 0 && item.pid <= 0xffffffff;
}

export function sessionRegistryKeyEndpoints(identity: SessionRegistryIdentity): string[] {
  if (!isSessionRegistryIdentity(identity)) throw new BackendAuthenticationError("Invalid session key identity");
  if (process.platform === "win32") return [`\\\\.\\pipe\\r-console-key-${identity.sessionId}`];
  if (!process.getuid) throw new Error("Private session keys are unavailable on this platform");
  const uid = process.getuid();
  const bases = process.platform === "darwin"
    ? [() => execFileSync("/usr/bin/getconf", ["DARWIN_USER_TEMP_DIR"], { encoding: "utf8", timeout: 1000 }).trim()]
    : [...(process.platform === "linux" ? [() => `/run/user/${uid}`] : []), () => os.userInfo().homedir];
  const endpoints: string[] = [];
  let failure: unknown;
  for (const base of bases) {
    try {
      const home = fs.realpathSync.native(base());
      for (let directory = home;; directory = path.dirname(directory)) {
        const stat = fs.lstatSync(directory);
        const owner = directory === home ? stat.uid === uid : stat.uid === uid || stat.uid === 0;
        const protectedEntry = (stat.mode & 0o022) === 0 ||
          (directory !== home && stat.uid === 0 && (stat.mode & 0o1000) !== 0);
        if (!stat.isDirectory() || !owner || !protectedEntry) throw new BackendAuthenticationError("Session key home is not protected from other users");
        if (directory === path.dirname(directory)) break;
      }
      endpoints.push(path.join(home, ".r-console", identity.sessionId.replace(/-/g, "")));
    } catch (error) { failure = error; }
  }
  if (!endpoints.length) throw failure;
  return [...new Set(endpoints)];
}

/** The broker uses a private Unix directory/socket or a local-only named pipe
 * with a user-only DACL. Its key is created and retained by the Rust runtime.
 * Endpoints are derived locally; a saved record cannot choose a network path. */
export async function readSessionRegistryKey(identity: SessionRegistryIdentity, nativeHelper?: string): Promise<Buffer> {
  return readSessionSecret(identity, nativeHelper, false);
}

/** Returned ASCII token belongs to one authentication operation; callers must zero it. */
export async function readSessionCredential(identity: SessionRegistryIdentity, nativeHelper?: string): Promise<Buffer> {
  const secret = await readSessionSecret(identity, nativeHelper, true);
  const token = Buffer.alloc(64);
  const hex = Buffer.from("0123456789abcdef", "ascii");
  try {
    for (let i = 0; i < 32; i++) { token[i * 2] = hex[secret[i] >>> 4]; token[i * 2 + 1] = hex[secret[i] & 15]; }
    return token;
  } finally { secret.fill(0); }
}

async function readSessionSecret(identity: SessionRegistryIdentity, nativeHelper: string | undefined, credential: boolean): Promise<Buffer> {
  if (!isSessionRegistryIdentity(identity)) throw new BackendAuthenticationError("Invalid session key identity");
  if (process.platform === "win32") {
    if (!nativeHelper) throw new Error("Native session key verification is unavailable");
    const secret = await execNativeHost(nativeHelper,
      [credential ? "--read-session-credential" : "--read-session-key", identity.sessionId, String(identity.pid)], "key", 4096, undefined, classifyBrokerFailure);
    if (secret.length !== 32) {
      secret.fill(0);
      throw new BackendAuthenticationError("Invalid session key response");
    }
    return secret;
  }
  const request = Buffer.alloc(37);
  request.write(credential ? "RCA1" : "RCK1", "ascii");
  return exchangeUnixBroker(identity, request);
}

/** A refused discovery connection can leave a pathname after an unclean process exit. */
function removeStaleUnixBroker(endpoint: string, directory: fs.Stats, socket: fs.Stats): void {
  // Allow the bind/listen startup window, and never remove a replaced endpoint or parent.
  if (Date.now() - socket.ctimeMs < 30_000 || !Number.isFinite(socket.ctimeMs)) return;
  try {
    const currentDirectory = fs.lstatSync(path.dirname(endpoint));
    const currentSocket = fs.lstatSync(endpoint);
    const uid = process.getuid!();
    if (!currentDirectory.isDirectory() || currentDirectory.uid !== uid || (currentDirectory.mode & 0o077) !== 0 ||
        currentDirectory.dev !== directory.dev || currentDirectory.ino !== directory.ino ||
        !currentSocket.isSocket() || currentSocket.uid !== uid || (currentSocket.mode & 0o077) !== 0 ||
        currentSocket.dev !== socket.dev || currentSocket.ino !== socket.ino || currentSocket.ctimeMs !== socket.ctimeMs) return;
    fs.unlinkSync(endpoint);
  } catch { /* Cleanup is best effort; discovery still reports the original connection result. */ }
}

async function exchangeUnixBroker(identity: { sessionId: string; pid?: number }, request: Buffer, retryUnavailable = true): Promise<Buffer> {
  const command = request.subarray(0, 4).toString("ascii");
  const operation: SessionOperation = command === "RCP3" ? "registration" : ["RCI1", "RCG3"].includes(command) ? "discovery" : "key";
  const endpoints = sessionRegistryKeyEndpoints({ ...identity, pid: identity.pid ?? 1 });
  const deadline = Date.now() + 3000;
  while (true) {
    let failure: unknown;
    let retryable = true;
    for (const endpoint of endpoints) {
      try {
        const directory = fs.lstatSync(path.dirname(endpoint));
        const socket = fs.lstatSync(endpoint);
        const uid = process.getuid!();
        if (!directory.isDirectory() || directory.uid !== uid || (directory.mode & 0o077) !== 0 ||
            !socket.isSocket() || socket.uid !== uid || (socket.mode & 0o077) !== 0) {
          throw new BackendAuthenticationError("Session key endpoint is not private to this user");
        }
        // Linux sockaddr_un has 108 bytes including its terminating NUL. Keep
        // the socket in the protected account directory and address long paths
        // through a held directory descriptor. HOME/TMPDIR never select a peer.
        let directoryFd: number | undefined;
        try {
          let connectPath = endpoint;
          if (process.platform === "linux" && Buffer.byteLength(endpoint) >= 108) {
            directoryFd = fs.openSync(path.dirname(endpoint), fs.constants.O_RDONLY |
              fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
            const opened = fs.fstatSync(directoryFd);
            if (!opened.isDirectory() || opened.uid !== uid || (opened.mode & 0o077) !== 0 ||
                opened.dev !== directory.dev || opened.ino !== directory.ino) {
              throw new BackendAuthenticationError("Session key directory changed before connection");
            }
            connectPath = `/proc/self/fd/${directoryFd}/${path.basename(endpoint)}`;
          }
          try {
            return await receiveBrokerResponse(connectPath, identity.pid, request, Math.max(1, deadline - Date.now()), operation);
          } catch (error) {
            if (command === "RCI1" && (error as NodeJS.ErrnoException).code === "ECONNREFUSED") {
              removeStaleUnixBroker(endpoint, directory, socket);
            }
            throw error;
          }
        } finally {
          if (directoryFd !== undefined) fs.closeSync(directoryFd);
        }
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        // Keep the first non-retryable rejection if later candidates also
        // fail. A valid fallback may still succeed, but a missing endpoint
        // must not hide a permission, authentication or timeout failure.
        if (retryable) failure = error;
        retryable &&= ["ENOENT", "ECONNREFUSED", "EBUSY", "EPIPE"].includes(code ?? "");
      }
    }
    if (!retryUnavailable || !retryable || Date.now() >= deadline) {
      if (failure instanceof BackendAuthenticationError || failure instanceof SessionScopeUnavailableError) throw failure;
      throw sessionFailure(failure, operation, "transport");
    }
    await new Promise(resolve => setTimeout(resolve, 20));
  }
}

function receiveBrokerResponse(endpoint: string, pid: number | undefined, request: Buffer, timeout: number, operation: SessionOperation): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ path: endpoint });
    let bytes = Buffer.alloc(0);
    let settled = false;
    const timer = setTimeout(() => finish(new SessionFailure(operation, "timeout")), timeout);
    socket.once("connect", () => socket.write(request));
    function finish(error?: Error, key?: Buffer): void {
      if (settled) { key?.fill(0); return; }
      settled = true;
      clearTimeout(timer);
      bytes.fill(0);
      socket.destroy();
      if (error) reject(error); else resolve(key!);
    }
    socket.on("error", error => finish(error));
    socket.on("close", () => { if (!settled) finish(new SessionFailure(operation, "transport", "ECONNRESET")); });
    socket.on("data", chunk => {
      if (settled) { chunk.fill(0); return; }
      const isKey = ["RCK1", "RCA1"].includes(request.subarray(0, 4).toString("ascii"));
      if (bytes.length + chunk.length > (isKey ? 41 : 13 + MAX_SESSION_RECORD_BYTES)) { chunk.fill(0); finish(new BackendAuthenticationError("Invalid session key response")); return; }
      const combined = Buffer.concat([bytes, chunk]);
      bytes.fill(0);
      chunk.fill(0);
      bytes = combined;
      if (bytes.length < (isKey ? 41 : 13)) return;
      const length = isKey ? 41 : 13 + bytes.readUInt32LE(9);
      if (length > 13 + MAX_SESSION_RECORD_BYTES || bytes.length > length) {
        finish(new BackendAuthenticationError("Invalid session broker response length")); return;
      }
      if (bytes.length < length) return;
      if (!bytes.subarray(0, 4).equals(request.subarray(0, 4)) || (pid !== undefined && bytes.readUInt32LE(4) !== pid)) {
        finish(new BackendAuthenticationError("Session key belongs to a different runtime"));
        return;
      }
      if (bytes[8] !== 0) {
        finish(bytes[8] === 1 && request.subarray(0, 4).toString("ascii") === "RCG3"
          ? new SessionScopeUnavailableError() : new BackendAuthenticationError("Invalid session key response"));
        return;
      }
      if (request.subarray(0, 4).toString("ascii") === "RCI1") {
        try {
          if (JSON.parse(bytes.subarray(13).toString("utf8")).pid !== bytes.readUInt32LE(4)) throw new Error();
        } catch { finish(new BackendAuthenticationError("Session connection identity mismatch")); return; }
      }
      const key = Buffer.from(bytes.subarray(isKey ? 9 : 13));
      finish(undefined, key);
    });
  });
}

export const MAX_SESSION_RECORD_BYTES = 64 * 1024;

/** Only private local IPC carries reconnect credentials; helper arguments contain identity only. */
export async function exchangeSessionRecord(identity: SessionRegistryIdentity, scope: string,
  record: unknown | undefined, nativeHelper?: string): Promise<unknown> {
  if (!isSessionRegistryIdentity(identity) || !/^[0-9a-f]{64}$/.test(scope)) throw new Error("Invalid session scope");
  const payload = record === undefined ? Buffer.alloc(0) : Buffer.from(JSON.stringify(record));
  if (payload.length > MAX_SESSION_RECORD_BYTES) { payload.fill(0); throw new Error("Session reconnect record too large"); }
  const request = Buffer.alloc(37 + (record === undefined ? 0 : 4 + payload.length));
  request.write(record === undefined ? "RCG3" : "RCP3", "ascii");
  Buffer.from(scope, "hex").copy(request, 4);
  if (record !== undefined) { request.writeUInt32LE(payload.length, 37); payload.copy(request, 41); }
  payload.fill(0);
  let response: Buffer | undefined;
  try {
    if (process.platform === "win32") {
      if (!nativeHelper) throw new Error("Native session verification is unavailable");
      response = await execNativeHost(nativeHelper, ["--session-record", identity.sessionId, String(identity.pid)],
        record === undefined ? "discovery" : "registration", MAX_SESSION_RECORD_BYTES, request, classifyBrokerFailure);
    } else response = await exchangeUnixBroker(identity, request, record !== undefined);
    return record === undefined ? JSON.parse(response.toString("utf8")) : undefined;
  } finally { request.fill(0); response?.fill(0); }
}

export type SessionConnectionInfo = SessionRegistryIdentity & { port: number; protocolVersion: number };

export function isSessionConnectionInfo(value: unknown): value is SessionConnectionInfo {
  const item = value as SessionConnectionInfo;
  return isSessionRegistryIdentity(item) && Number.isInteger(item.port) && item.port > 0 && item.port <= 65535 &&
    Number.isInteger(item.protocolVersion) && item.protocolVersion > 0;
}

/** Discover identity through the same protected broker used for credentials. */
export async function readSessionConnection(sessionId: string, nativeHelper?: string, pid?: number): Promise<SessionConnectionInfo> {
  if (!isSessionRegistryIdentity({ sessionId, pid: pid ?? 1 })) throw new BackendAuthenticationError("Invalid session connection identity");
  let response: Buffer;
  if (process.platform === "win32") {
    if (!nativeHelper) throw new Error("Native session verification is unavailable");
    response = await execNativeHost(nativeHelper, ["--session-connection", sessionId, String(pid ?? 0)], "discovery", 4096, undefined, classifyBrokerFailure);
  } else {
    const request = Buffer.alloc(37); request.write("RCI1");
    response = await exchangeUnixBroker({ sessionId, pid }, request, false);
  }
  try {
    let info: unknown;
    try { info = JSON.parse(response.toString("utf8")); }
    catch { throw new BackendAuthenticationError("Invalid session connection response"); }
    if (!isSessionConnectionInfo(info) || info.sessionId !== sessionId || (pid !== undefined && info.pid !== pid)) {
      throw new BackendAuthenticationError("Session connection identity mismatch");
    }
    return info;
  } finally { response.fill(0); }
}
