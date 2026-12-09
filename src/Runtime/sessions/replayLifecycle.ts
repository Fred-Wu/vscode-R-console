import { createHash } from "crypto";
import type { PersistedConsoleRecord } from "./persistentSessionRegistry";

type Snapshot = { entry: PersistedConsoleRecord; digest: string };
type Save = (entries: PersistedConsoleRecord[], canContinue: () => boolean) => Promise<boolean>;
const SAVE_BUDGET_MS = 8000;

/** Replay is optional: only explicit lifecycle events capture a new snapshot. */
export class ReplayLifecycle {
  private readonly pending = new Map<string, Snapshot>();
  private readonly saved = new Map<string, string>();
  private queue: Promise<void> = Promise.resolve();
  constructor(private readonly isLive: (entry: PersistedConsoleRecord) => boolean,
    private readonly onError: () => void, private readonly budgetMs = SAVE_BUDGET_MS) {}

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

  flush(save: Save): Promise<void> {
    const deadline = Date.now() + this.budgetMs;
    let expired = false;
    const canContinue = () => !expired && Date.now() < deadline;
    const work = this.queue.then(async () => {
      if (!canContinue()) return;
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
      timer = setTimeout(() => { expired = true; this.onError(); resolve(); }, this.budgetMs);
    });
    return Promise.race([work.catch(() => { if (!expired) this.onError(); }), bounded])
      .finally(() => { expired = true; if (timer) clearTimeout(timer); });
  }
}
