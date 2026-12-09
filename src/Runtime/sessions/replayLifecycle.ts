import { createHash } from "crypto";
import type { PersistedConsoleRecord } from "./persistentSessionRegistry";

type Snapshot = { entry: PersistedConsoleRecord; digest: string };
export type ReplaySaveCheck = (() => boolean) & { readonly deadline?: number };
type Save = (entries: PersistedConsoleRecord[], canContinue: ReplaySaveCheck) => Promise<boolean>;
// VS Code gives the extension host at most five seconds to deactivate.
// Reserve 1.5s for extension resource disposal, and 1.5s of saving for commit.
export const REPLAY_SAVE_BUDGET_MS = 3500;
export const REPLAY_COMMIT_RESERVE_MS = 1500;

/** Replay is optional: only explicit lifecycle events capture a new snapshot. */
export class ReplayLifecycle {
  private readonly pending = new Map<string, Snapshot>();
  private readonly saved = new Map<string, string>();
  private queue: Promise<void> = Promise.resolve();
  constructor(private readonly isLive: (entry: PersistedConsoleRecord) => boolean,
    private readonly onError: () => void, private readonly budgetMs = REPLAY_SAVE_BUDGET_MS) {}

  private snapshot(entry: PersistedConsoleRecord): Snapshot {
    // Clone at the lifecycle event; later terminal mutations cannot change this save.
    const serialized = JSON.stringify(entry);
    return { entry: JSON.parse(serialized), digest: createHash("sha256").update(serialized).digest("hex") };
  }

  capture(entry: PersistedConsoleRecord): void {
    if (entry.runtimeOnly || !this.isLive(entry)) return;
    const id = entry.terminal.runtime.sessionId;
    try {
      const snapshot = this.snapshot(entry);
      if (this.saved.get(id) === snapshot.digest && !this.pending.has(id)) return;
      this.pending.set(id, snapshot);
    } catch { this.onError(); }
  }

  forget(id: string): void {
    this.pending.delete(id);
    this.saved.delete(id);
  }

  flush(save: Save, requestedDeadline = Date.now() + this.budgetMs): Promise<void> {
    const deadline = Math.min(requestedDeadline, Date.now() + this.budgetMs);
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      if (this.pending.size) this.onError();
      return Promise.resolve();
    }
    let expired = false;
    const canContinue: ReplaySaveCheck = Object.assign(() => !expired && Date.now() < deadline, { deadline });
    const work = this.queue.then(async () => {
      if (!canContinue()) {
        if (!expired && this.pending.size) this.onError();
        return;
      }
      const batch: Snapshot[] = [];
      for (const [id, snapshot] of this.pending) {
        if (!this.isLive(snapshot.entry)) this.forget(id);
        else if (this.saved.get(id) === snapshot.digest) this.pending.delete(id);
        else batch.push(snapshot);
      }
      if (!batch.length) return;
      if (await save(batch.map(snapshot => snapshot.entry), canContinue)) {
        for (const snapshot of batch) {
          const id = snapshot.entry.terminal.runtime.sessionId;
          if (!this.pending.has(id)) continue; // Confirmed exit retired this identity.
          this.saved.set(id, snapshot.digest);
          if (this.pending.get(id) === snapshot) this.pending.delete(id);
        }
      }
    });
    this.queue = work.catch(() => {});
    let timer: NodeJS.Timeout | undefined;
    const bounded = new Promise<void>(resolve => {
      timer = setTimeout(() => { expired = true; this.onError(); resolve(); }, remaining);
    });
    return Promise.race([work.catch(() => { if (!expired) this.onError(); }), bounded])
      .finally(() => { expired = true; if (timer) clearTimeout(timer); });
  }
}
