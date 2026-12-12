import type { PersistedConsoleRecord } from "./persistentSessionRegistry";

export type ReplaySaveCheck = (() => boolean) & { readonly deadline?: number };
type Save = (entries: PersistedConsoleRecord[], canContinue: ReplaySaveCheck) => Promise<boolean>;
// One deadline for all graceful shutdown work, below the extension host's five-second limit.
export const DEACTIVATION_BUDGET_MS = 4500;

export async function beforeDeadline(work: Promise<unknown>, deadline: number): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([work, new Promise<void>(resolve => {
      timer = setTimeout(resolve, Math.max(0, deadline - Date.now()));
    })]);
  } finally { if (timer) clearTimeout(timer); }
}

export class ReplayLifecycle {
  private readonly pending = new Map<string, PersistedConsoleRecord>();
  private readonly flushing = new Set<Set<string>>();
  cancelSave(id: string): void {
    this.forget(id);
    for (const excluded of this.flushing) excluded.add(id);
  }

  constructor(private readonly isLive: (entry: PersistedConsoleRecord) => boolean,
    private readonly onError: () => void, private readonly budgetMs = DEACTIVATION_BUDGET_MS) {}

  capture(entry: PersistedConsoleRecord): void {
    if (entry.runtimeOnly || !this.isLive(entry)) return;
    try { this.pending.set(entry.terminal.runtime.sessionId, JSON.parse(JSON.stringify(entry))); }
    catch { this.onError(); }
  }

  forget(id: string): void { this.pending.delete(id); }

  async flush(save: Save, deadline = Date.now() + this.budgetMs): Promise<void> {
    const entries = [...this.pending.values()].filter(this.isLive);
    this.pending.clear();
    if (!entries.length) return;
    if (Date.now() >= deadline) { this.onError(); return; }
    let finished = false, cancelled = false;
    const canContinue: ReplaySaveCheck = Object.assign(() => !cancelled && Date.now() < deadline, { deadline });
    const excluded = new Set<string>();
    this.flushing.add(excluded);
    const work = Promise.resolve().then(() => {
      this.flushing.delete(excluded);
      const eligible = entries.filter(entry => !excluded.has(entry.terminal.runtime.sessionId));
      return !eligible.length || save(eligible, canContinue);
    }).catch(() => this.onError())
      .finally(() => { finished = true; });
    await beforeDeadline(work, deadline);
    cancelled = true;
    if (!finished) this.onError();
  }
}
