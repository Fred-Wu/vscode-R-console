import * as path from "path";
import { Worker, type WorkerOptions } from "worker_threads";
import { librarySignature, reportPackageInventory, packageInventoryPublication, type LibraryInventory, type PackageInstallation, type PackageInventoryChange, type PackageInventoryReportState } from "./packageInventory";
import type { LibraryPin } from "./libraryLocationPin";
import type { LibraryMonitoringReview } from "./libraryMonitoringNotice";

type Reply = { epoch?: number; library?: LibraryInventory; value?: unknown; error?: string };
type Slot = {
  library: string; worker: Worker; epoch: number; active: boolean; exited: boolean; stopped?: boolean; review?: number;
  offer?: { id: number; epoch: number; library: LibraryInventory };
  unresponsive?: boolean; startupTimer?: NodeJS.Timeout;
  controls: Map<string, object>; controlFlight?: number; committedOffer?: number;
  request?: { id: number; resolve(reply: Reply): void; reject(error: Error): void };
};
type Options = {
  workerPath?: string;
  waitMs?: number;
  createWorker?: (filename: string, options: WorkerOptions) => Worker;
};

/** Filesystem calls and watcher registration are isolated per configured library.
 * A blocked worker retains its slot until exit; retries never spawn replacements. */
export class PackageInventoryCoordinator {
  private readonly reportState: PackageInventoryReportState = {};
  private readonly slots = new Map<string, Slot>();
  private paths: string[] = [];
  private libraries: LibraryInventory[] = [];
  private packages = new Map<string, PackageInstallation>();
  private initialized = false;
  private revision = 0;
  private sequence = 0;
  private disposed = false;
  private busy = false;
  private timer?: NodeJS.Timeout;
  private timerDue = 0;
  private pending?: Promise<void>;
  private again = false;
  private retryDelay = 1000;
  private failure?: { key: string; attempts: number };
  private readonly waitMs: number;

  constructor(private readonly onChange: (change: PackageInventoryChange) => Promise<void>,
    private readonly log: (message: string) => void,
    private readonly onLocationChange: (review: LibraryMonitoringReview) => void,
    private readonly options: Options = {}) {
    this.waitMs = options.waitMs ?? 5000;
  }

  setLibraryPaths(paths: string[]): void {
    if (this.disposed || JSON.stringify(paths) === JSON.stringify(this.paths)) return;
    this.paths = [...new Set(paths)];
    this.failure = undefined;
    this.revision++;
    for (const [library, slot] of this.slots) {
      if (this.paths.includes(library) && slot.active) continue;
      slot.active = false;
      clearTimeout(slot.startupTimer);
      slot.request?.reject(new Error("Library removed"));
      // terminate() may wait for a blocked OS call. Keep the slot until exit.
      if (slot.exited) this.slots.delete(library);
      else void slot.worker.terminate().catch(() => {});
    }
    for (const library of this.paths) if (!this.slots.has(library)) this.startWorker(library);
    this.schedule(250);
  }

  private startWorker(library: string): void {
    if (this.disposed || !this.paths.includes(library)) return;
    // Removed paths can remain inside an uninterruptible kernel call. Allow
    // only four extra retired slots across configuration churn.
    if (this.slots.size >= this.paths.length + 4) {
      this.log(`[Libraries] Monitoring deferred: ${library} - waiting for retired filesystem workers to exit`);
      return;
    }
    let worker: Worker;
    try { worker = (this.options.createWorker ?? ((file, options) => new Worker(file, options)))(
      this.options.workerPath ?? path.join(__dirname, "packageInventoryWorker.js"), { workerData: { library } }); }
    catch (error) {
      this.log(`[Libraries] Monitoring unavailable: ${library} - worker could not start (${String(error)})`);
      return;
    }
    const slot: Slot = { library, worker, epoch: 0, active: true, exited: false, controls: new Map() };
    this.slots.set(library, slot);
    slot.startupTimer = setTimeout(() => {
      if (!this.disposed && slot.active && !slot.exited && !slot.offer) this.unresponsive(slot);
    }, this.waitMs);
    slot.startupTimer.unref();
    worker.on("message", message => {
      if (message.type === "controlDone") {
        if (slot.controlFlight === message.control) slot.controlFlight = undefined;
        this.flushControl(slot);
        return;
      }
      if (message.type === "reply") {
        const request = slot.request;
        if (!request || request.id !== message.request) return;
        slot.request = undefined;
        if (message.error) request.reject(new Error(message.error)); else request.resolve(message);
        return;
      }
      if (!slot.active || slot.stopped || this.disposed) return;
      if (message.type === "log") this.log(message.message);
      else if (message.type === "invalidate") slot.epoch = message.epoch;
      else if (message.type === "offer") {
        clearTimeout(slot.startupTimer);
        slot.epoch = message.epoch;
        slot.offer = message;
        this.schedule(50);
      } else if (message.type === "review") this.locationReview(library, slot, message);
    });
    worker.on("error", error => {
      slot.request?.reject(error);
      slot.request = undefined;
      this.log(`[Libraries] Monitoring unavailable: ${library} - ${error.message}; reconfigure to retry`);
    });
    worker.on("exit", () => {
      clearTimeout(slot.startupTimer);
      slot.exited = true;
      slot.epoch++;
      if (slot.active && !slot.stopped && !this.disposed) this.log(`[Libraries] Monitoring stopped: ${library} - worker exited; reconfigure to retry`);
      slot.request?.reject(new Error("Library worker exited"));
      slot.request = undefined;
      if (!slot.active) {
        this.slots.delete(library);
        if (!this.disposed) for (const configured of this.paths) {
          if (!this.slots.has(configured)) this.startWorker(configured);
        }
      }
      this.schedule(0);
    });
    if (this.busy) this.control(slot, "busy", { type: "busy", busy: true });
    worker.unref();
  }

  private control(slot: Slot, key: string, message: object): void {
    slot.controls.set(key, message);
    this.flushControl(slot);
  }

  private flushControl(slot: Slot): void {
    if (this.disposed || !slot.active || slot.exited || slot.stopped || slot.controlFlight !== undefined) return;
    const next = slot.controls.entries().next().value;
    if (!next) return;
    slot.controls.delete(next[0]);
    slot.controlFlight = ++this.sequence;
    slot.worker.postMessage({ ...next[1], control: slot.controlFlight });
  }

  private async request(slot: Slot, message: object): Promise<Reply> {
    if (this.disposed || !slot.active || slot.exited || slot.stopped) throw new Error("Library worker unavailable");
    // Retain an outstanding operation after its deadline. No additional work
    // is queued on a worker whose filesystem call has not returned.
    if (slot.request) throw new Error("Library worker is still busy");
    const id = ++this.sequence;
    const promise = new Promise<Reply>((resolve, reject) => { slot.request = { id, resolve, reject }; });
    slot.worker.postMessage({ ...message, request: id });
    let timer: NodeJS.Timeout | undefined;
    let timedOut = false;
    void promise.then(() => { if (timedOut) this.schedule(0); }, () => { if (timedOut) this.schedule(0); });
    try {
      return await Promise.race([promise, new Promise<never>((_, reject) => {
        timer = setTimeout(() => { timedOut = true; this.unresponsive(slot); reject(new Error("Library worker deadline exceeded")); }, this.waitMs);
      })]);
    } finally { clearTimeout(timer); }
  }

  private unresponsive(slot: Slot): void {
    if (slot.unresponsive) return;
    slot.unresponsive = true;
    this.log(`[Libraries] Monitoring temporarily unavailable: ${slot.library} - filesystem worker deadline exceeded; waiting for the outstanding operation to finish before retrying`);
    this.schedule(0);
  }

  private locationReview(library: string, slot: Slot, message: { id: number; previousRoot?: string; entry: string; reason: string }): void {
    slot.review = message.id;
    const current = () => !this.disposed && slot.active && !slot.exited && !slot.stopped && slot.review === message.id && this.paths.includes(library);
    this.onLocationChange({ library, previousRoot: message.previousRoot, entry: message.entry, reason: message.reason,
      isCurrent: current,
      review: async () => current() ? (await this.request(slot, { type: "review", id: message.id })).value as LibraryPin | undefined : undefined,
      approve: async proposal => {
        if (!current()) return false;
        try {
          const accepted = (await this.request(slot, { type: "approve", id: message.id, proposal })).value === true && current();
          if (accepted) slot.review = undefined;
          return accepted;
        } catch { return false; }
      },
      reject: () => {
        if (!current()) return;
        // Stop locally before requesting termination: a blocked approval may
        // finish late, but it must never reactivate a rejected location.
        slot.stopped = true;
        clearTimeout(slot.startupTimer);
        slot.review = undefined;
        slot.request?.reject(new Error("Library monitoring stopped"));
        this.log(`[Libraries] Monitoring stopped by user: ${library}; reconfigure to resume`);
        void slot.worker.terminate().catch(() => {});
        this.schedule(0);
      },
    });
  }

  setRuntimeBusy(busy: boolean): void {
    if (this.disposed || busy === this.busy) return;
    this.busy = busy;
    this.revision++;
    for (const slot of this.slots.values()) if (slot.active && !slot.exited) this.control(slot, "busy", { type: "busy", busy });
    if (!busy) this.schedule(250);
  }

  private schedule(delay: number): void {
    if (this.disposed || this.busy) return;
    if (this.pending) { this.again = true; return; }
    const due = Date.now() + delay;
    if (this.timer && this.timerDue <= due) return;
    clearTimeout(this.timer);
    this.timerDue = due;
    this.timer = setTimeout(() => { this.timer = undefined; void this.refresh(false); }, delay);
    this.timer.unref();
  }

  refresh(rescan = true): Promise<void> {
    if (this.disposed || this.busy) return Promise.resolve();
    if (rescan) this.failure = undefined;
    if (rescan) for (const slot of this.slots.values()) {
      if (slot.active && !slot.exited && !slot.request) this.control(slot, "refresh", { type: "refresh" });
    }
    if (this.pending) { this.again = true; return this.pending; }
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    let failed = false;
    const task = this.publish().catch(error => {
      failed = true;
      this.log(`[Libraries] Could not refresh package inventory: ${String(error)}`);
    }).finally(() => {
      this.pending = undefined;
      const retry = failed ? this.retryDelay : 50;
      if (failed) this.retryDelay = Math.min(30000, this.retryDelay * 2); else this.retryDelay = 1000;
      if ((failed && (this.failure?.attempts ?? 0) < 5) || this.again) { this.again = false; this.schedule(retry); }
    });
    this.pending = task;
    return task;
  }

  private retained(library: string): LibraryInventory {
    const previous = this.libraries.find(item => item.path === library);
    const slot = this.slots.get(library);
    const revalidating = !!slot?.active && !slot.exited && !slot.stopped && !slot.unresponsive &&
      (!previous?.unavailable || !!previous.revalidating);
    return { ...previous, path: library, packages: previous?.packages ?? new Map(), unavailable: true,
      initializing: previous?.initializing ?? !previous, revalidating };
  }

  private async publish(): Promise<void> {
    const revision = this.revision;
    const current = () => !this.disposed && !this.busy && this.revision === revision;
    const offered = new Map(this.paths.map(library => [library, this.slots.get(library)?.offer]));
    const orderChanged = JSON.stringify(this.paths) !== JSON.stringify(this.libraries.map(library => library.path));
    if (this.initialized && !orderChanged && ![...offered].some(([library, offer]) =>
      (offer && offer.id !== this.slots.get(library)?.committedOffer) ||
      (this.slots.get(library)?.exited && !this.libraries.find(row => row.path === library)?.unavailable) ||
      (this.slots.get(library)?.unresponsive && !this.slots.get(library)?.request) ||
      (this.slots.get(library)?.stopped && !this.libraries.find(row => row.path === library)?.suspended))) return;
    let libraries = this.paths.map(library => offered.get(library)?.library ?? this.retained(library));
    let validated = new Map<string, number>();
    let publication: PackageInventoryChange;
    const revalidate = async (pins = true): Promise<PackageInventoryChange> => {
      const next = new Map<string, number>();
      libraries = await Promise.all(libraries.map(async library => {
        const slot = this.slots.get(library.path), offer = offered.get(library.path);
        if (slot?.stopped) return { ...this.retained(library.path), suspended: true };
        if (!current() || !slot?.active || slot.exited || !offer || slot.offer !== offer) return this.retained(library.path);
        if (!pins) {
          if (slot.epoch !== offer.epoch && !library.suspended && !library.unavailable) return this.retained(library.path);
          next.set(library.path, slot.epoch);
          return library;
        }
        try {
          const reply = await this.request(slot, { type: "validate", id: offer.id, pins: true });
          if (!current() || slot.offer !== offer || reply.epoch !== slot.epoch) return this.retained(library.path);
          next.set(library.path, reply.epoch!);
          offer.epoch = reply.epoch!;
          offer.library = reply.library!;
          if (slot.unresponsive && !reply.library!.unavailable && !reply.library!.suspended) {
            slot.unresponsive = false;
            this.log(`[Libraries] Monitoring restored: ${library.path}`);
          }
          return reply.library!;
        } catch { return this.retained(library.path); }
      }));
      validated = next;
      publication = packageInventoryPublication(libraries, this.libraries, this.packages, this.initialized,
        () => current() && libraries.every(library => library.suspended || library.unavailable ||
          this.slots.get(library.path)?.epoch === validated.get(library.path)), revalidate);
      return publication;
    };
    let accepted = false, failed = false;
    try {
      // Do not publish an empty initial inventory just because workers are starting.
      if (!this.initialized && this.paths.length && ![...offered.values()].some(Boolean) &&
          this.paths.some(library => {
            const slot = this.slots.get(library);
            return slot && !slot.unresponsive && !slot.exited && !slot.stopped;
          })) return;
      const candidate = await revalidate(false);
      const changed = candidate.libraries.some(library => (validated.has(library.path) || this.slots.get(library.path)?.exited ||
        this.slots.get(library.path)?.stopped || this.slots.get(library.path)?.unresponsive) &&
        librarySignature(library) !== librarySignature(this.libraries.find(previous => previous.path === library.path) ?? this.retained(library.path)));
      // A quiet sibling finishing first must not reconcile an older snapshot
      // while changed libraries are still confirming their observations.
      if (this.initialized && !orderChanged && !changed) { accepted = true; return; }
      const key = JSON.stringify(candidate.libraries.map(librarySignature));
      if (this.failure?.key !== key) this.failure = { key, attempts: 0 };
      if (this.failure.attempts >= 5) { failed = true; return; }
      try { await this.onChange(candidate); }
      catch (error) {
        failed = true;
        if (++this.failure.attempts === 5) {
          this.log("[Libraries] Automatic reconciliation retries stopped after five failed attempts; waiting for changed library observations or explicit reconfiguration");
        }
        throw error;
      }
      accepted = publication!.isCurrent();
      if (!accepted) { this.again = true; return; }
      this.failure = undefined;
      reportPackageInventory(publication!, this.libraries, this.packages, this.initialized, this.log, this.reportState);
      this.libraries = publication!.libraries;
      this.packages = publication!.packages;
      this.initialized = true;
    } finally {
      for (const [library, offer] of offered) {
        const slot = this.slots.get(library);
        if (!offer || !slot?.active || slot.exited) continue;
        const commit = accepted && validated.has(library) && slot.offer === offer;
        if (commit) slot.committedOffer = offer.id;
        this.control(slot, "ack", { type: "ack", id: offer.id, accepted: commit, failed });
      }
    }
  }

  dispose(): void {
    this.disposed = true;
    this.revision++;
    clearTimeout(this.timer);
    for (const slot of this.slots.values()) {
      slot.active = false;
      clearTimeout(slot.startupTimer);
      slot.request?.reject(new Error("Inventory disposed"));
      void slot.worker.terminate().catch(() => {});
    }
  }
}
