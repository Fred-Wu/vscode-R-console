import { BackendAuthenticationError } from "../backend/backendAuthentication";
import { classifyBrokerFailure, isSessionConnectionInfo, isSessionRegistryIdentity, MAX_SESSION_RECORD_BYTES,
  SessionForeignUserError, SessionScopeUnavailableError, type SessionConnectionInfo, type SessionRegistryIdentity } from "./sessionRegistryKey";
import { MAX_CONNECTION_ATTEMPTS, RECONNECT_RETRY_MS, WINDOWS_BROKER_BUDGET_MS,
  nativeHostLaunchFailure, sessionFailure, SessionFailure, spawnNativeHost, withNativeHostLaunch, type SessionOperation } from "./sessionFailure";

export type SessionAttachmentInfo = { info: SessionConnectionInfo; credential: Buffer; replayKey?: Buffer; replayFailure?: Error };
export type PreparedSessionAttachment = SessionAttachmentInfo & { attempt: number; deadline: number };
type Reply = { index: number; stage: number; pid: number; bytes: Buffer; error?: Error };
const DISCOVERY_GROUP_MS = 10_000;

function run(executable: string, args: string[], input: Buffer, deadline: number, operation: SessionOperation,
  count: number, stages: readonly number[], receive: (reply: Reply) => void, checkActive?: () => void): Promise<Error | undefined> {
  return withNativeHostLaunch(executable, () => new Promise<Error | undefined>(resolve => {
    let data: Buffer = Buffer.alloc(0), done = false;
    const progress = new Uint8Array(count);
    let child: ReturnType<typeof spawnNativeHost>;
    const finish = (error?: Error) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      data.fill(0);
      if (error && child && child.exitCode === null && child.signalCode === null) child.kill();
      resolve(error);
    };
    const timer = setTimeout(() => finish(new SessionFailure(operation, "timeout")), Math.max(1, deadline - Date.now()));
    try {
      checkActive?.();
      if (Date.now() >= deadline) { finish(new SessionFailure(operation, "timeout")); return; }
      child = spawnNativeHost(executable, args, { stdio: ["pipe", "pipe", "ignore"], windowsHide: true, shell: false }, operation);
      const failed = (error: Error) => finish(nativeHostLaunchFailure(executable) ?? sessionFailure(error, operation, "helper"));
      child.once("error", failed);
      child.stdin!.on("error", failed);
      child.stdout!.on("error", failed);
      child.once("close", code => finish(code !== 0 || data.length || progress.some(stage => stage !== stages.length)
        ? new SessionFailure(operation, "helper", undefined, code ?? undefined) : undefined));
      child.stdout!.on("data", (chunk: Buffer) => {
        if (done) { chunk.fill(0); return; }
        const next = Buffer.concat([data, chunk]);
        data.fill(0); chunk.fill(0); data = next;
        let offset = 0;
        try {
          while (data.length - offset >= 16) {
            const index = data.readUInt32LE(offset), length = data.readUInt32LE(offset + 4), pid = data.readUInt32LE(offset + 8);
            const stage = data[offset + 12], status = data[offset + 13];
            if (index >= count || stage !== stages[progress[index]] || status > 1 || data.readUInt16LE(offset + 14) !== 0 ||
                length > MAX_SESSION_RECORD_BYTES || (status === 1 && length > 4096)) throw new SessionFailure(operation, "invalid");
            if (data.length - offset < 16 + length) break;
            const bytes = data.subarray(offset + 16, offset + 16 + length);
            const error = status === 1 ? classifyBrokerFailure(bytes, operation) ?? new SessionFailure(operation, "helper") : undefined;
            progress[index] = error ? stages.length : progress[index] + 1;
            receive({ index, stage, pid, bytes, error });
            bytes.fill(0);
            offset += 16 + length;
          }
          const remaining = Buffer.from(data.subarray(offset));
          data.fill(0); data = remaining;
          if (data.length > 16 + MAX_SESSION_RECORD_BYTES) throw new SessionFailure(operation, "invalid");
        } catch (error) { finish(error instanceof Error ? error : new SessionFailure(operation, "invalid")); }
      });
      child.stdin!.end(input, () => input.fill(0));
    } catch (error) { finish(error instanceof Error ? error : new SessionFailure(operation, "helper")); }
  })).catch(error => error instanceof Error ? error : sessionFailure(error, operation, "helper"))
    .finally(() => input.fill(0));
}

function connection(reply: Reply, sessionId: string, expectedPid?: number): SessionConnectionInfo {
  let info: unknown;
  try { info = JSON.parse(reply.bytes.toString("utf8")); }
  catch { throw new BackendAuthenticationError("Invalid session connection response"); }
  if (!isSessionConnectionInfo(info) || info.sessionId !== sessionId || info.pid !== reply.pid ||
      (expectedPid !== undefined && info.pid !== expectedPid)) throw new BackendAuthenticationError("Session connection identity mismatch");
  return info;
}

function cutoff(deadline: number): Buffer {
  const bytes = Buffer.alloc(8);
  bytes.writeBigUInt64LE(BigInt(deadline));
  return bytes;
}

export async function registerSession(executable: string, identity: SessionRegistryIdentity, scope: string,
  record: unknown, registered?: () => void, deadline = Date.now() + WINDOWS_BROKER_BUDGET_MS): Promise<SessionConnectionInfo> {
  if (!isSessionRegistryIdentity(identity) || !/^[0-9a-f]{64}$/.test(scope)) throw new BackendAuthenticationError("Invalid session identity");
  const payload = Buffer.from(JSON.stringify(record));
  if (!payload.length || payload.length > MAX_SESSION_RECORD_BYTES) { payload.fill(0); throw new SessionFailure("registration", "invalid"); }
  const input = Buffer.alloc(8 + 41 + payload.length);
  cutoff(deadline).copy(input); input.write("RCP3", 8); Buffer.from(scope, "hex").copy(input, 12);
  input.writeUInt32LE(payload.length, 45); payload.copy(input, 49); payload.fill(0);
  let info: SessionConnectionInfo | undefined, failure: Error | undefined;
  const error = await run(executable, ["--register-session", identity.sessionId, String(identity.pid)], input, deadline, "registration", 1, [0, 1], reply => {
    if (reply.error) { failure = reply.error; return; }
    if (reply.stage === 0) {
      if (reply.pid !== identity.pid || reply.bytes.length) throw new BackendAuthenticationError("Invalid session registration response");
      registered?.();
    } else info = connection(reply, identity.sessionId, identity.pid);
  });
  if (error || failure || !info) throw error ?? failure ?? new SessionFailure("registration", "helper");
  return info;
}

/** Preparation runs before terminal creation so replay can use the same helper as authentication. */
export async function prepareSessionAttachment(executable: string, identity: SessionRegistryIdentity, replay = false, checkActive?: () => void): Promise<PreparedSessionAttachment> {
  const deadline = Date.now() + WINDOWS_BROKER_BUDGET_MS;
  for (let attempt = 1; ; attempt++) {
    try {
      const connection = await readSessionAttachment(executable, identity, replay, deadline, checkActive);
      return { ...connection, attempt, deadline };
    } catch (error) {
      if (!(error instanceof SessionFailure && error.runtimeRetryable) || attempt >= MAX_CONNECTION_ATTEMPTS ||
          Date.now() + RECONNECT_RETRY_MS >= deadline) throw error;
      await new Promise(resolve => setTimeout(resolve, RECONNECT_RETRY_MS));
    }
  }
}

export async function readSessionAttachment(executable: string, identity: SessionRegistryIdentity, replay = false,
  deadline = Date.now() + WINDOWS_BROKER_BUDGET_MS, checkActive?: () => void): Promise<SessionAttachmentInfo> {
  if (!isSessionRegistryIdentity(identity)) throw new BackendAuthenticationError("Invalid session identity");
  let info: SessionConnectionInfo | undefined, credential: Buffer | undefined, replayKey: Buffer | undefined, failure: Error | undefined, replayFailure: Error | undefined;
  const error = await run(executable, ["--attach-session", identity.sessionId, String(identity.pid), replay ? "1" : "0"],
    cutoff(deadline), deadline, "key", 1, replay ? [1, 2, 3] : [1, 2], reply => {
      if (reply.error) { if (reply.stage === 3) replayFailure = reply.error; else failure = reply.error; return; }
      if (reply.stage === 1) { info = connection(reply, identity.sessionId, identity.pid); return; }
      if (reply.pid !== identity.pid || reply.bytes.length !== 32) throw new BackendAuthenticationError("Invalid session key response");
      if (reply.stage === 3) replayKey = Buffer.from(reply.bytes);
      else {
        credential = Buffer.alloc(64);
        const hex = "0123456789abcdef";
        for (let i = 0; i < 32; i++) { credential[i * 2] = hex.charCodeAt(reply.bytes[i] >>> 4); credential[i * 2 + 1] = hex.charCodeAt(reply.bytes[i] & 15); }
      }
    }, checkActive);
  if (!info || !credential || failure || (error && (!replay || error instanceof BackendAuthenticationError || (error instanceof SessionFailure && error.stage === "invalid")))) {
    credential?.fill(0); replayKey?.fill(0);
    throw error ?? failure ?? new SessionFailure("key", "helper");
  }
  return { info, credential, replayKey, replayFailure: replayFailure ?? (replay && !replayKey ? error ?? new SessionFailure("key", "helper") : undefined) };
}

export async function discoverSessions(executable: string, ids: readonly string[], scope: string): Promise<{ records: unknown[]; complete: boolean; failure?: SessionFailure }> {
  if (!ids.length) return { records: [], complete: true };
  if (ids.length > 65_536 || !/^[0-9a-f]{64}$/.test(scope) || !ids.every(sessionId => isSessionRegistryIdentity({ sessionId, pid: 1 }))) {
    throw new SessionFailure("discovery", "invalid");
  }
  const input = Buffer.alloc(36 + ids.length * 36);
  Buffer.from(scope, "hex").copy(input); input.writeUInt32LE(ids.length, 32);
  ids.forEach((id, index) => input.write(id, 36 + index * 36, 36, "ascii"));
  const infos = new Map<number, SessionConnectionInfo>(), records: unknown[] = [];
  let failure: SessionFailure | undefined;
  const failed = (error: Error) => {
    if (error instanceof SessionScopeUnavailableError || error instanceof SessionForeignUserError ||
        (error instanceof SessionFailure && error.stage === "transport" && ["ENOENT", "ECONNREFUSED"].includes(error.code ?? ""))) return;
    failure ??= sessionFailure(error, "discovery");
  };
  const error = await run(executable, ["--discover-sessions"], input, Date.now() + Math.ceil(ids.length / 4) * DISCOVERY_GROUP_MS + 1000,
    "discovery", ids.length, [1, 4], reply => {
      if (reply.error) { failed(reply.error); return; }
      try {
        if (reply.stage === 1) { infos.set(reply.index, connection(reply, ids[reply.index])); return; }
        const identity = infos.get(reply.index), record = JSON.parse(reply.bytes.toString("utf8"));
        if (!identity || reply.pid !== identity.pid || record?.terminal?.runtime?.pid !== identity.pid || record.terminal.runtime.sessionId !== identity.sessionId) {
          throw new BackendAuthenticationError("Invalid session record identity");
        }
        records.push({ ...record, terminal: { ...record.terminal, runtime: identity } });
      } catch (error) { failed(error instanceof Error ? error : new SessionFailure("discovery", "invalid")); }
    });
  if (error) failed(error);
  return { records, complete: !failure, ...(failure ? { failure } : {}) };
}
