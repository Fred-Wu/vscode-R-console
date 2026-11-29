/** Shared by every console in this extension host, including terminating workers. */
export class PackageInventoryWorkerBudget {
  private allocated = 0;
  private readonly waiting = new Set<() => void>();

  constructor(readonly limit = 32) {
    if (!Number.isSafeInteger(limit) || limit < 1) throw new Error("Invalid library worker limit");
  }

  acquire(): (() => void) | undefined {
    if (this.allocated >= this.limit) return;
    this.allocated++;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.allocated--;
      queueMicrotask(() => {
        for (const resume of [...this.waiting]) {
          if (this.allocated >= this.limit) break;
          resume();
        }
      });
    };
  }

  wait(resume: () => void): void { this.waiting.add(resume); }
  cancel(resume: () => void): void { this.waiting.delete(resume); }
}

export const packageInventoryWorkerBudget = new PackageInventoryWorkerBudget();
