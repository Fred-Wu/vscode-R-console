import * as fs from "fs";
import * as path from "path";
import { exchangeSessionRecord, readSessionConnection, sessionRegistryKeyEndpoints, SessionScopeUnavailableError, SessionForeignUserError, type SessionRegistryIdentity } from "./sessionRegistryKey";
import { nativeHostLaunchFailure, nativeHostLaunchPaused, sessionFailure, SessionFailure } from "./sessionFailure";

export type SessionDiscovery = { records: unknown[]; complete: boolean; failure?: SessionFailure };

export interface SessionReconnectStore {
  load(scope: string): Promise<SessionDiscovery>;
  save(identity: SessionRegistryIdentity, scope: string, record: unknown): Promise<void>;
  retry?(): void;
}

/** OS endpoint names locate brokers; every connection record comes from runtime memory. */
export class RuntimeSessionReconnectStore implements SessionReconnectStore {
  private nextCandidate = 0;
  private readonly failedCandidates = new Map<string, SessionFailure>();
  constructor(private readonly nativeHelper?: string) {}
  retry(): void { this.failedCandidates.clear(); }

  async save(identity: SessionRegistryIdentity, scope: string, record: unknown): Promise<void> {
    await exchangeSessionRecord(identity, scope, record, this.nativeHelper);
  }

  async load(scope: string): Promise<SessionDiscovery> {
    try { return await this.loadInternal(scope); }
    catch (error) { return { records: [], complete: false, failure: sessionFailure(error, "discovery") }; }
  }

  private async loadInternal(scope: string): Promise<SessionDiscovery> {
    const paused = process.platform === "win32" && this.nativeHelper && nativeHostLaunchPaused(this.nativeHelper)
      && nativeHostLaunchFailure(this.nativeHelper);
    if (paused) return { records: [], complete: false, failure: paused };
    let failure: SessionFailure | undefined;
    const failed = (error: unknown) => { failure ??= sessionFailure(error, "discovery"); };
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
          if (!stat.isDirectory() || stat.uid !== process.getuid!() || (stat.mode & 0o077) !== 0) {
            failed(new Error("Unsafe broker directory")); continue;
          }
          for (const entry of await fs.promises.readdir(directory, { withFileTypes: true })) {
            if (!entry.isSocket() || !/^[0-9a-f]{32}$/.test(entry.name)) continue;
            ids.add(entry.name.replace(/^(........)(....)(....)(....)(............)$/, "$1-$2-$3-$4-$5"));
          }
        } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") failed(error); }
      }
    }
    for (const id of this.failedCandidates.keys()) if (!ids.has(id)) this.failedCandidates.delete(id);
    const candidates = [...ids].sort();
    const start = this.nextCandidate % Math.max(1, candidates.length);
    // Stale endpoints must not consume a page that hides a live runtime on first open.
    const count = candidates.length, deadline = Date.now() + 5000;
    const records: unknown[] = [];
    let next = 0;
    await Promise.all(Array.from({ length: Math.min(4, count) }, async () => {
      while (next < count && Date.now() < deadline) {
        if (process.platform === "win32" && this.nativeHelper && nativeHostLaunchPaused(this.nativeHelper)) {
          failure = nativeHostLaunchFailure(this.nativeHelper); break;
        }
        const sessionId = candidates[(start + next++) % candidates.length];
        const previous = this.failedCandidates.get(sessionId);
        if (previous) { failed(previous); continue; }
        try {
          const identity = await readSessionConnection(sessionId, this.nativeHelper);
          const record = await exchangeSessionRecord(identity, scope, undefined, this.nativeHelper);
          const terminal = (record as { terminal?: { runtime?: SessionRegistryIdentity } })?.terminal;
          const runtime = terminal?.runtime;
          if (runtime?.pid === identity.pid && runtime.sessionId === identity.sessionId) {
            records.push({ ...record as object, terminal: { ...terminal, runtime: identity } });
          } else failed(new Error("Invalid session record identity"));
        } catch (error) {
          if (error instanceof SessionScopeUnavailableError || error instanceof SessionForeignUserError) continue;
          if ((!(error instanceof SessionFailure) || error.stage === "transport") && ["ENOENT", "ECONNREFUSED"].includes((error as NodeJS.ErrnoException).code ?? "")) continue;
          const rejected = sessionFailure(error, "discovery");
          // A failed candidate must not freeze discovery of other runtimes.
          if (rejected.stage !== "launch") {
            if (this.failedCandidates.size >= 256) this.failedCandidates.delete(this.failedCandidates.keys().next().value!);
            this.failedCandidates.set(sessionId, rejected);
          }
          failed(rejected);
        }
      }
    }));
    this.nextCandidate = (start + next) % Math.max(1, candidates.length);
    return { records, complete: !failure && next >= candidates.length, ...(failure ? { failure } : {}) };
  }
}
