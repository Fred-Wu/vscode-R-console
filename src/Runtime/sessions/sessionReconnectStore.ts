import * as fs from "fs";
import * as path from "path";
import { exchangeSessionRecord, readSessionConnection, sessionRegistryKeyEndpoints, type SessionRegistryIdentity } from "./sessionRegistryKey";

export interface SessionReconnectStore {
  load(scope: string): Promise<unknown[]>;
  save(identity: SessionRegistryIdentity, scope: string, record: unknown): Promise<void>;
}

/** OS endpoint names locate brokers; every connection record comes from runtime memory. */
export class RuntimeSessionReconnectStore implements SessionReconnectStore {
  private nextCandidate = 0;
  constructor(private readonly nativeHelper?: string) {}

  async save(identity: SessionRegistryIdentity, scope: string, record: unknown): Promise<void> {
    await exchangeSessionRecord(identity, scope, record, this.nativeHelper);
  }

  async load(scope: string): Promise<unknown[]> {
    const ids = new Set<string>();
    if (process.platform === "win32") {
      // readdir uses NtQueryDirectoryFile; opendir uses Win32 FindFirstFile,
      // which cannot enumerate the named-pipe namespace.
      for (const name of await fs.promises.readdir("\\\\.\\pipe\\")) {
        const match = /^r-console-key-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/.exec(name);
        if (match) ids.add(match[1]);
      }
    } else {
      const endpoints = sessionRegistryKeyEndpoints({ sessionId: "00000000-0000-0000-0000-000000000000", pid: 1 });
      for (const endpoint of endpoints) {
        try {
          const directory = path.dirname(endpoint), stat = await fs.promises.lstat(directory);
          if (!stat.isDirectory() || stat.uid !== process.getuid!() || (stat.mode & 0o077) !== 0) continue;
          for (const entry of await fs.promises.readdir(directory, { withFileTypes: true })) {
            if (!entry.isSocket() || !/^[0-9a-f]{32}$/.test(entry.name)) continue;
            ids.add(entry.name.replace(/^(........)(....)(....)(....)(............)$/, "$1-$2-$3-$4-$5"));
          }
        } catch { /* An absent or inaccessible broker location contributes no sessions. */ }
      }
    }
    const candidates = [...ids].sort();
    const start = this.nextCandidate % Math.max(1, candidates.length);
    const count = Math.min(256, candidates.length), deadline = Date.now() + 5000;
    const records: unknown[] = [];
    let next = 0;
    await Promise.all(Array.from({ length: Math.min(4, count) }, async () => {
      while (next < count && Date.now() < deadline) {
        const sessionId = candidates[(start + next++) % candidates.length];
        try {
          const identity = await readSessionConnection(sessionId, this.nativeHelper);
          const record = await exchangeSessionRecord(identity, scope, undefined, this.nativeHelper);
          const terminal = (record as { terminal?: { runtime?: SessionRegistryIdentity } })?.terminal;
          const runtime = terminal?.runtime;
          if (runtime?.pid === identity.pid && runtime.sessionId === identity.sessionId) {
            records.push({ ...record as object, terminal: { ...terminal, runtime: identity } });
          }
        } catch { /* Exited runtimes, foreign scopes and incompatible brokers are skipped. */ }
      }
    }));
    this.nextCandidate = (start + next) % Math.max(1, candidates.length);
    return records;
  }
}
