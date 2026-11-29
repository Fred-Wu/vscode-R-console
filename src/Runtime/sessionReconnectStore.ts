import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { exchangeSessionRecord, isSessionRegistryIdentity, type SessionRegistryIdentity } from "./sessionRegistryKey";

export interface SessionReconnectStore {
  load(scope: string): Promise<unknown[]>;
  save(identity: SessionRegistryIdentity, scope: string, record: unknown): Promise<void>;
}

/** Bootstrap files are discovery hints only. The private broker authenticates every candidate. */
export class RuntimeSessionReconnectStore implements SessionReconnectStore {
  constructor(private readonly nativeHelper?: string) {}

  async save(identity: SessionRegistryIdentity, scope: string, record: unknown): Promise<void> {
    await exchangeSessionRecord(identity, scope, record, this.nativeHelper);
  }

  async load(scope: string): Promise<unknown[]> {
    const candidates: SessionRegistryIdentity[] = [];
    const directory = await fs.promises.opendir(os.tmpdir());
    let scanned = 0;
    for await (const entry of directory) {
      if (++scanned > 16384 || candidates.length >= 256) break;
      const match = /^r-console-session-([0-9a-f-]{36})\.json$/.exec(entry.name);
      if (!match || !entry.isFile()) continue;
      let handle: fs.promises.FileHandle | undefined;
      try {
        handle = await fs.promises.open(path.join(os.tmpdir(), entry.name), fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
        const stat = await handle.stat();
        if (!stat.isFile() || stat.size > 4096) continue;
        const buffer = Buffer.alloc(4097);
        const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
        if (bytesRead > 4096) continue;
        const value = JSON.parse(buffer.subarray(0, bytesRead).toString("utf8"));
        const identity = { sessionId: match[1], pid: value.pid };
        if (!isSessionRegistryIdentity(identity)) continue;
        try { process.kill(identity.pid, 0); }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== "EPERM") continue; }
        candidates.push(identity);
      } catch { /* Stale, replaced or malformed discovery hints are not credentials. */ }
      finally { await handle?.close(); }
    }
    const records: unknown[] = [];
    const deadline = Date.now() + 5000;
    let next = 0;
    await Promise.all(Array.from({ length: Math.min(4, candidates.length) }, async () => {
      while (next < candidates.length && Date.now() < deadline) {
        const identity = candidates[next++];
        try {
          const record = await exchangeSessionRecord(identity, scope, undefined, this.nativeHelper);
          const runtime = (record as { terminal?: { runtime?: SessionRegistryIdentity } })?.terminal?.runtime;
          if (runtime?.pid === identity.pid && runtime.sessionId === identity.sessionId) records.push(record);
        } catch { /* Foreign scopes, exited processes and older brokers are not recoverable candidates. */ }
      }
    }));
    return records;
  }
}
