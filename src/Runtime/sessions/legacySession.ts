import * as net from "net";
import { readSessionCredential, readSessionConnection } from "./sessionRegistryKey";
import { WindowsRuntimeSelection } from "./windowsRuntimeSelection";
import { encodeShutdownFrame, parseBackendFrames } from "../backend/backendProtocol";
import { authenticateBackendSocket } from "../backend/backendAuthentication";
import { getPersistedRuntimePid, isLegacyConsoleRecord, isProcessAlive, type LegacyConsoleRecord } from "./persistentSessionRegistry";

/** Explicit, confirmed cleanup only. Never used as an authentication fallback. */
export async function closeLegacySession(entry: LegacyConsoleRecord, nativeHelper?: string, selection?: WindowsRuntimeSelection): Promise<void> {
  if (!isLegacyConsoleRecord(entry)) throw new Error("This is not a valid session using an older protocol version.");
  const pid = getPersistedRuntimePid(entry.terminal)!;
  if (!isProcessAlive(pid)) return;
  const { sessionId, port, authToken, protocolVersion } = entry.terminal.runtime;
  let preparedCredential: Buffer | undefined;
  if (!authToken) {
    const prepared = process.platform === "win32" && nativeHelper ? await (selection ?? new WindowsRuntimeSelection(nativeHelper, "shutdown"))
      .prepare({ sessionId, pid }, undefined, undefined, { port, protocolVersion }) : undefined;
    preparedCredential = prepared?.credential;
    const info = prepared?.info ?? await readSessionConnection(sessionId, pid);
    if (info.port !== port || info.protocolVersion !== protocolVersion) {
      preparedCredential?.fill(0);
      throw new Error("The runtime connection identity has changed.");
    }
  }
  const credential = preparedCredential ?? (authToken ? Buffer.from(authToken, "ascii") : await readSessionCredential({ sessionId, pid }));
  let socket: net.Socket;
  try {
    socket = net.createConnection({ host: "127.0.0.1", port });
    await authenticateBackendSocket(socket, credential);
  } finally { credential.fill(0); }
  // Authentication and shutdown remain compatible across later protocol upgrades.
  await new Promise<void>((resolve, reject) => {
    let carry: Buffer = Buffer.alloc(0);
    let bytes = 0;
    let ready = false;
    let matchedPid = false;
    let sent = false;
    let settled = false;
    const finish = (error?: Error): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      if (error) reject(error); else resolve();
    };
    const timer = setTimeout(() => finish(new Error("The old session did not acknowledge shutdown. Its record has been kept.")), 5000);
    // Windows can reset the stream as the backend exits. After sending shutdown,
    // process exit below is the success criterion, not a clean TCP close.
    socket.on("error", (error) => finish(sent ? undefined : error));
    socket.on("close", () => finish(sent ? undefined : new Error("The old session closed before its identity could be checked.")));
    socket.on("data", (chunk: Buffer) => {
      if (sent) return;
      bytes += chunk.length;
      if (bytes > 2 * 1024 * 1024) { finish(new Error("Unexpected old-session response.")); return; }
      const parsed = parseBackendFrames(chunk, carry);
      carry = parsed.carry;
      if (parsed.error) { finish(new Error("The endpoint is not a compatible old R Console session.")); return; }
      for (const event of parsed.events) {
        if (event.type === "backend-ready") {
          if (event.protocolVersion !== protocolVersion || event.backend !== "embedded-r-host" || !event.capabilities.includes("shutdown")) {
            finish(new Error("The endpoint does not match the saved session protocol.")); return;
          }
          ready = true;
        } else if (event.type === "session-state") {
          if (event.pid !== pid) { finish(new Error("The endpoint belongs to a different process.")); return; }
          matchedPid = true;
        }
      }
      if (ready && matchedPid) {
        sent = true;
        // This is the only command sent. Use the verified connection rather
        // than killing a PID that could be reused between inspection and exit.
        socket.end(encodeShutdownFrame());
      }
    });
    socket.resume();
  });
  const deadline = Date.now() + 5000;
  while (isProcessAlive(pid)) {
    if (Date.now() >= deadline) throw new Error("The old session is still running after shutdown. Its record has been kept.");
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}
