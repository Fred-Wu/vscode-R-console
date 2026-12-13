import type { PersistedConsoleRecord } from "./persistentSessionRegistry";

export type ReplaySaveCheck = (() => boolean) & { readonly deadline?: number; settled?(sessionId: string): void };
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
    for (const active of this.flushing) active.delete(id);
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
    const active = new Set(entries.map(entry => entry.terminal.runtime.sessionId));
    this.flushing.add(active);
    const canContinue: ReplaySaveCheck = Object.assign(() => !cancelled && Date.now() < deadline, {
      deadline, settled: (id: string) => active.delete(id),
    });
    const work = Promise.resolve().then(() => {
      const eligible = entries.filter(entry => active.has(entry.terminal.runtime.sessionId));
      return !eligible.length || save(eligible, canContinue);
    }).catch(() => { if (!cancelled && active.size) this.onError(); })
      .finally(() => { finished = true; });
    await beforeDeadline(work, deadline);
    cancelled = true;
    this.flushing.delete(active);
    if (!finished && active.size) this.onError();
  }
}
