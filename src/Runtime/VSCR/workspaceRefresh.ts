import type { RuntimeHost } from "../../Terminal/rTerminal/runtime";
import type { WorkspaceData } from "./types";

// A busy runtime resumes at the next live main prompt. A submitted read can
// also lose its place to interactive inspection while R stays at that prompt.
export function readWorkspace(host: RuntimeHost, target: "workspace" | "search-path") {
  const session = host.rProcess;
  if (!session || host.attachment?.closing || host.attachment?.runtimeReady === false ||
      host.mode !== "ready" || !host.promptReady || host.promptKind !== "main" ||
      host.activeSubmission || host.awaitingExecutionStart) return undefined;
  if (host.submissionPending || host.submissionQueue?.length) return Promise.resolve(undefined);
  const backend = host.runtimeBackend;
  const request = backend?.inspectMemberNames?.(session, { target, root: ".GlobalEnv", steps: [] });
  // The request map can be full even when the host supports this read.
  if (!request && backend?.hasCapability?.(session, `${target}-inspection`)) return Promise.resolve(undefined);
  return request?.then(result => result.status === "workspace" && host.rProcess === session &&
    host.mode !== "closed" && !host.attachment?.closing ? result.data : undefined);
}

export type WorkspaceReader = () => Promise<WorkspaceData | undefined> | undefined;

const RETRY_DELAYS_MS = [50, 200];

export class WorkspaceRefresh {
  private active?: Promise<WorkspaceData | undefined>;
  private pending = false;
  private retry?: NodeJS.Timeout;

  constructor(
    private readonly read: WorkspaceReader,
    private readonly publish: (data: WorkspaceData | undefined) => WorkspaceData | undefined
  ) {}

  reset(): void {
    clearTimeout(this.retry);
    this.active = undefined;
    this.pending = false;
  }

  request(changed = false): Promise<WorkspaceData | undefined> {
    // Concurrent callers share the read. A newer notification needs one
    // more read, even when the earlier snapshot happens to succeed.
    if (this.active) {
      if (changed) this.pending = true;
      return this.active;
    }
    this.pending = true;
    return this.resume();
  }

  resume(attempt = 0): Promise<WorkspaceData | undefined> {
    if (this.active || !this.pending) return this.active ?? Promise.resolve(undefined);
    clearTimeout(this.retry);
    const request = this.read();
    if (!request) return Promise.resolve(this.publish(undefined));
    this.pending = false;
    const active = request.catch(() => undefined).then(data => {
      if (this.active !== active) return undefined;
      this.active = undefined;
      if (this.pending) return this.resume();
      if (!data) {
        this.pending = true;
        const delay = RETRY_DELAYS_MS[attempt];
        if (delay !== undefined) this.retry = setTimeout(() => void this.resume(attempt + 1), delay);
      }
      return this.publish(data);
    });
    this.active = active;
    return active;
  }
}
