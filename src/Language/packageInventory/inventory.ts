import * as fs from "fs";
import * as path from "path";
import { EventEmitter } from "events";
import { LibraryPathEntryMonitor } from "./monitoring/libraryPathEntryMonitor";
import { captureLibraryPin, checkLibraryPin, checkLibraryPinAsync, describeLibraryPinChange, LibraryPinChanged,
  sameLibraryPin, type LibraryPin, type LibraryPinChange } from "./filesystem/libraryLocationPin";
import type { LibraryMonitoringReview } from "./monitoring/libraryMonitoringNotice";
import { inspectInstallation, verifyDirectoryAsync, type InstallationIdentity } from "./filesystem/packageInstallationIdentity";
import { DirectoryEntryLimitError, MAX_DIRECTORY_ENTRIES, readBoundedDirectory } from "./filesystem/boundedDirectory";
import { libraryLstat, yieldLibraryWork } from "./filesystem/libraryFilesystem";

// A library may be on a slow network drive; bound watcher fanout per root.
const MAX_PACKAGE_WATCHES_PER_LIBRARY = 128;
const MAX_PACKAGE_READ_RETRIES = 5;
const MAX_RECOVERY_RETRIES = 5;
const LIBRARY_SCAN_WAIT_MS = 1000;

/** A superseded publication needs a fresh observation, without failure recovery. */
export class InventoryPublicationDeferred extends Error {}

class PackageRecordLimitError extends Error {
  constructor(directory: string) {
    super(`Retained package records exceed ${MAX_DIRECTORY_ENTRIES} entries: ${directory}`);
  }
}

export function librarySignature(library: LibraryInventory): string {
  return JSON.stringify([library.path, library.root,
    [...library.packages.values()].map(item => [item.name, item.identity]), [...(library.deferred ?? [])],
    [...(library.unmonitored ?? [])].sort(), [...(library.unavailablePackages?.keys() ?? [])].sort(),
    library.suspended ?? false, library.unavailable ?? false, library.initializing ?? false, library.locked ?? false,
    library.revalidating ?? false]);
}

export type PackageInstallation = {
  name: string;
  path: string;
  target: string;
  identity: string;
  // The symlink entry itself, never its destination, supplies this identity.
  linked?: boolean;
};

export type LibraryInventory = {
  path: string;
  // Canonical root captured by the approved location pin.
  root?: string;
  packages: Map<string, PackageInstallation>;
  // Paths deferred by installation locks or unreadable package metadata.
  deferred?: Map<string, string[]>;
  // Package-local read failures must not invalidate the rest of the library.
  unavailablePackages?: Map<string, string>;
  // Names excluded from monitoring because their installation contains links.
  unmonitored?: Set<string>;
  suspended?: boolean;
  // Keep verified state when a configured library is temporarily inaccessible.
  unavailable?: boolean;
  // A retained snapshot awaits verification; unavailable still excludes it from reconciliation.
  revalidating?: boolean;
  // No verified inventory has been published for this root yet.
  initializing?: boolean;
  // A whole-library lock covers names not yet observed by the monitor.
  locked?: boolean;
  // An unfinished scan supplies no stability observation.
  pending?: boolean;
};
export type PackageInventoryChange = {
  libraries: LibraryInventory[];
  packages: Map<string, PackageInstallation>;
  changed: string[];
  unmonitored?: string[];
  unmonitoredRoots?: string[];
  // Include every observed copy: R can skip an invalid higher-priority entry.
  changedInstallationPaths?: string[];
  isCurrent: () => boolean;
  // Rebuild a pending publication with changed libraries excluded.
  revalidate?: (validatePins?: boolean) => PackageInventoryChange | Promise<PackageInventoryChange>;
};

export type PackageInventoryReportState = { paths?: string[]; monitoring?: string[]; totalsPending?: boolean };

export class PackageInventory {
  private readonly reportState: PackageInventoryReportState = {};
  private paths: string[] = [];
  private libraries: LibraryInventory[] = [];
  private packages = new Map<string, PackageInstallation>();
  private readonly watchers = new Map<string, PackageDirectoryWatcher>();
  private readonly entryMonitor: LibraryPathEntryMonitor;
  // A configuration authorises one physical directory and its ancestry.
  // Neither notifications nor watcher recovery may replace this identity.
  private readonly pins = new Map<string, LibraryPin>();
  private readonly suspended = new Set<string>();
  private readonly unavailable = new Set<string>();
  // Bounded metadata recovery budgets, independent of watcher failures.
  private readonly packageReadRetries = new Map<string, Map<string, number>>();
  private readonly reviews = new Map<string, LibraryMonitoringReview>();
  private timer: NodeJS.Timeout | undefined;
  private retryTimer: NodeJS.Timeout | undefined;
  private retryDelay = 1000;
  private retryAttempts = 0;
  private retryExhausted = false;
  private pending: Promise<void> | undefined;
  private readonly libraryRevisions = new Map<string, number>();
  // Keep one operation per configured path, including operations that outlive
  // a publication deadline or configuration change. Completed reads are reused.
  private readonly scans = new Map<string, {
    revision: number; eventRevision: number; promise: Promise<LibraryInventory | undefined>;
    complete: boolean; result?: LibraryInventory;
  }>();
  private readonly publicationChecks = new Map<string, {
    promise: Promise<boolean>; current: () => boolean; complete: boolean; result?: boolean;
  }>();
  private readonly candidates = new Map<string, string>();
  private timerDue = 0;
  private initialized = false;
  private disposed = false;
  private revision = 0;
  private readonly dirtyLibraries = new Set<string>();
  // Ambiguous events can be directory metadata touches with no package change.
  private readonly unconfirmedLibraries = new Set<string>();
  private runtimeBusy = false;
  private scanAfterEvaluation = false;
  private readonly lockedLibraries = new Set<string>();
  private readonly eventRecoveries = new Set<string>();

  constructor(
    private readonly onChange: (change: PackageInventoryChange) => Promise<void>,
    private readonly log: (message: string) => void,
    private readonly onLocationChange: (review: LibraryMonitoringReview) => void = () => {},
    private readonly options: { onInvalidated?: (observing?: boolean) => void; onMonitoringWork?: (running: boolean) => void;
      reportInventory?: boolean; publishUnchanged?: boolean } = {},
  ) {
    this.entryMonitor = new LibraryPathEntryMonitor(
      library => this.validateForEvent(library), message => this.log(message), fs, undefined, library => {
        if (this.eventRecoveries.has(library) || (this.watchers.has(library) && !this.unavailable.has(library))) return;
        this.eventRecoveries.add(library);
        queueMicrotask(() => {
          this.eventRecoveries.delete(library);
          if (this.disposed || !this.paths.includes(library) || this.suspended.has(library)) return;
          if (!this.watchers.has(library)) this.watchLibrary(library, true);
          this.dirtyLibraries.add(library);
          this.schedule(250);
        });
      }, options.onMonitoringWork);
  }

  /** Accumulate one console evaluation's filesystem changes until its main prompt. */
  setRuntimeBusy(busy: boolean): void {
    if (this.disposed || this.runtimeBusy === busy) return;
    this.runtimeBusy = busy;
    if (busy && (this.timer || this.retryTimer || this.pending || this.candidates.size)) this.scanAfterEvaluation = true;
    // Cancel unfinished scans at evaluation entry. Completed observations keep
    // their validity until a filesystem event or configuration change arrives.
    if (busy && (this.pending || this.scans.size)) {
      this.revision++;
      this.options.onInvalidated?.(false);
    }
    this.candidates.clear();
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = undefined;
    for (const watcher of this.watchers.values()) watcher.setPaused(busy);
    if (!busy) {
      // Preserve recovery work as well as events collected during evaluation.
      if (this.paths.some(library => !this.watchers.has(library) && !this.suspended.has(library)) ||
          this.hasPackageReadRetries() || this.unavailable.size) this.scheduleRetry();
      if (this.scanAfterEvaluation || !this.initialized || this.pending || this.dirtyLibraries.size || this.unconfirmedLibraries.size) this.schedule(250);
      this.scanAfterEvaluation = false;
    }
  }

  private validateForEvent(library: string): boolean {
    if (this.disposed || !this.paths.includes(library) || this.suspended.has(library)) return false;
    this.options.onMonitoringWork?.(true);
    try { return this.libraryTarget(library) !== undefined; }
    catch {
      // A transient failure is not a new identity. Keep the pin and recover
      // through the normal inventory retry path, without registering a watch.
      if (!this.unavailable.has(library)) {
        this.dirtyLibraries.add(library);
        this.schedule(250);
      } else this.scheduleRetry();
      return false;
    } finally { this.options.onMonitoringWork?.(false); }
  }

  setLibraryPaths(paths: string[]): void {
    if (this.disposed || JSON.stringify(paths) === JSON.stringify(this.paths)) return;
    const active = new Set(paths);
    const previous = new Set(this.paths);
    this.paths = [...paths];
    this.revision++;
    this.options.onInvalidated?.();
    this.candidates.clear();
    for (const library of previous) {
      if (active.has(library)) continue;
      this.watchers.get(library)?.close();
      this.watchers.delete(library);
      this.pins.delete(library);
      this.reviews.delete(library);
      this.suspended.delete(library);
      this.unavailable.delete(library);
      this.packageReadRetries.delete(library);
      this.dirtyLibraries.delete(library);
      this.unconfirmedLibraries.delete(library);
      this.lockedLibraries.delete(library);
      this.libraryRevisions.delete(library);
      if (this.scans.get(library)?.complete) this.scans.delete(library);
      if (this.publicationChecks.get(library)?.complete) this.publicationChecks.delete(library);
      this.entryMonitor.remove(library);
    }
    for (const library of paths) {
      if (!previous.has(library)) this.pinLibrary(library);
      if (!this.suspended.has(library) && !this.watchers.has(library)) this.watchLibrary(library);
    }
    this.schedule(0);
  }

  private pinLibrary(library: string): void {
    let pin: LibraryPin;
    try { pin = captureLibraryPin(library); }
    catch (error) {
      if (error instanceof LibraryPinChanged) this.suspendLibrary(library, error.change);
      else {
        this.suspended.add(library);
        this.dirtyLibraries.add(library);
        this.log(`[Libraries] Monitoring suspended: ${library} - unable to pin the configured root: ${String(error)}; reconfigure to resume`);
      }
      return;
    }
    this.installPin(library, pin);
  }

  private installPin(library: string, pin: LibraryPin): void {
    this.pins.set(library, pin);
    this.suspended.delete(library);
    this.unavailable.delete(library);
    this.packageReadRetries.delete(library);
    this.reviews.delete(library);
    this.revision++;
    this.options.onInvalidated?.();
    this.candidates.clear();
    this.dirtyLibraries.add(library);
    this.log(pin.configured.length
      ? `[Libraries] Library alias: ${library} -> ${pin.root}`
      : `[Libraries] Pinned library: ${pin.root}`);
    this.entryMonitor.add(library, pin);
  }

  private suspendLibrary(library: string, change: LibraryPinChange): void {
    if (this.disposed || !this.paths.includes(library) || this.suspended.has(library)) return;
    const pin = this.pins.get(library);
    this.suspended.add(library);
    this.unavailable.delete(library);
    this.packageReadRetries.delete(library);
    this.libraryRevisions.set(library, (this.libraryRevisions.get(library) ?? 0) + 1);
    this.options.onInvalidated?.();
    this.candidates.delete(library);
    this.watchers.get(library)?.close();
    this.watchers.delete(library);
    this.dirtyLibraries.add(library);
    this.unconfirmedLibraries.delete(library);
    this.entryMonitor.remove(library);
    const reason = describeLibraryPinChange(library, pin, change);
    this.log(`[Libraries] Monitoring suspended: ${library} - ${reason}: ${change.entry}`);
    const review: LibraryMonitoringReview = {
      library, previousRoot: pin?.root, entry: change.entry, reason,
      isCurrent: () => !this.disposed && this.paths.includes(library) && this.reviews.get(library) === review,
      review: () => review.isCurrent() ? captureLibraryPin(library) : undefined,
      reject: () => { if (review.isCurrent()) this.reviews.delete(library); },
      approve: proposal => {
        if (!review.isCurrent()) return false;
        let current: LibraryPin;
        try { current = captureLibraryPin(library); }
        catch { return false; }
        if (!sameLibraryPin(proposal, current) || !review.isCurrent()) return false;
        this.installPin(library, current);
        this.watchLibrary(library, true);
        this.schedule(250);
        return !this.suspended.has(library);
      },
    };
    this.reviews.set(library, review);
    this.schedule(250);
    try { this.onLocationChange(review); }
    catch { /* Notification failure must leave monitoring suspended. */ }
  }

  private libraryTarget(library: string): LibraryPin | undefined {
    if (this.disposed || this.suspended.has(library)) return undefined;
    const pin = this.pins.get(library);
    if (!pin) return undefined;
    const change = checkLibraryPin(pin);
    if (change) {
      this.suspendLibrary(library, change);
      return undefined;
    }
    return pin;
  }

  private async libraryTargetAsync(library: string, isCurrent: () => boolean): Promise<LibraryPin | undefined> {
    const pin = this.pins.get(library);
    const current = () => isCurrent() && !this.disposed && !this.suspended.has(library) && this.pins.get(library) === pin;
    if (!pin || !current()) return;
    const change = await checkLibraryPinAsync(pin, current);
    if (!current()) return;
    if (change) { this.suspendLibrary(library, change); return; }
    return pin;
  }

  private watchLibrary(library: string, recovering = false): void {
    this.options.onMonitoringWork?.(true);
    try { this.startLibraryWatch(library, recovering); }
    finally { this.options.onMonitoringWork?.(false); }
  }

  private startLibraryWatch(library: string, recovering: boolean): void {
    if (this.disposed || this.suspended.has(library) || this.watchers.has(library)) return;
    let watcher: PackageDirectoryWatcher | undefined;
    try {
      const pin = this.libraryTarget(library);
      if (!pin) return;
      const root = pin.root;
      watcher = new PackageDirectoryWatcher(root, () => this.libraryTarget(library) === pin,
        async current => await this.libraryTargetAsync(library, current) === pin, (event, filename) => {
        if (this.disposed || this.watchers.get(library) !== watcher) return;
        this.libraryRevisions.set(library, (this.libraryRevisions.get(library) ?? 0) + 1);
        this.options.onInvalidated?.();
        this.candidates.delete(library);
        if (!this.validateForEvent(library)) return;
        this.entryMonitor.onLibraryEvent(library);
        if (this.disposed || this.watchers.get(library) !== watcher) return;
        const name = filename ? String(filename) : "";
        // Directory notifications trigger a metadata identity check. Delayed
        // or duplicate events alone do not establish an installation change.
        if (event === "change" || !name || name === path.basename(root) || name.includes(path.sep)) {
          this.unconfirmedLibraries.add(library);
        } else {
          this.dirtyLibraries.add(library);
        }
        this.schedule(250);
      }, (reason) => this.log(`[Libraries] Limited package monitoring: ${library} - ${reason}; root events remain active`), this.runtimeBusy,
      this.options.onMonitoringWork);
      if (this.libraryTarget(library) !== pin) { watcher.close(); return; }
      watcher.on("error", error => {
        if (this.disposed || this.watchers.get(library) !== watcher) return;
        this.watchers.delete(library);
        watcher?.close();
        if (this.suspended.has(library)) return;
        this.validateForEvent(library);
        if (this.suspended.has(library)) return;
        this.log(`[Libraries] Could not watch ${library}: ${String(error)}`);
        this.scheduleRetry();
      });
      this.watchers.set(library, watcher);
      this.dirtyLibraries.add(library);
      if (recovering) this.entryMonitor.add(library, pin);
      if (!this.suspended.has(library)) this.log(`[Libraries] ${recovering ? "Watcher restored" : "Watching folder"}: ${library}`);
    } catch (error) {
      watcher?.close();
      if (this.suspended.has(library)) return;
      this.validateForEvent(library);
      if (this.suspended.has(library)) return;
      this.log(`[Libraries] Could not watch ${library}: ${String(error)}`);
      this.scheduleRetry();
    }
  }

  private async installationLocks(library: string, entries: fs.Dirent[], isCurrent: () => boolean,
    validate: () => Promise<boolean>): Promise<Set<string>> {
    const locked = new Set<string>();
    for (const entry of entries) {
      if (!isCurrent()) break;
      if (!entry.isDirectory()) continue;
      const named = /^00LOCK-([A-Za-z][A-Za-z0-9.]*)$/.exec(entry.name);
      if (named) locked.add(named[1]);
      else if (entry.name === "00LOCK") {
        locked.add("*");
        // Inspect ordinary backup directories for packages absent at discovery.
        // Check each component before descending into the next one.
        const lockPath = path.join(library, "00LOCK");
        let folder = lockPath;
        let lockStat: fs.Stats | undefined;
        for (let depth = 0; depth < 2; depth++) {
          try {
            if (!await validate() || !isCurrent()) break;
            if (lockStat) await verifyDirectoryAsync(lockPath, lockStat);
            if (!isCurrent()) break;
            const stat = await libraryLstat(folder);
            if (!await validate() || !isCurrent()) break;
            if (lockStat) await verifyDirectoryAsync(lockPath, lockStat);
            if (!isCurrent()) break;
            if (!stat.isDirectory()) break;
            lockStat ??= stat;
            const validateFolder = async () => {
              if (!await validate() || !isCurrent()) return false;
              await verifyDirectoryAsync(lockPath, lockStat!);
              if (!isCurrent()) return false;
              if (folder !== lockPath) await verifyDirectoryAsync(folder, stat);
              return isCurrent();
            };
            const items = await readBoundedDirectory(folder, isCurrent, validateFolder);
            if (!items || !await validateFolder()) break;
            for (const item of items) {
              if (item.isDirectory() && /^[A-Za-z][A-Za-z0-9.]*$/.test(item.name)) locked.add(item.name);
            }
          } catch (error) {
            const code = (error as NodeJS.ErrnoException).code;
            if (code !== "ENOENT" && code !== "ENOTDIR" && code !== "ESTALE" && code !== "ELOOP") throw error;
            break;
          }
          folder = path.join(folder, "00new");
        }
      }
    }
    return locked;
  }

  private hasPackageReadRetries(): boolean {
    return [...this.packageReadRetries].some(([library, retries]) =>
      !this.suspended.has(library) && !this.unavailable.has(library) &&
      [...retries.values()].some(remaining => remaining > 0));
  }

  private updatePackageReadRetries(libraries: LibraryInventory[]): void {
    for (const library of libraries) {
      if (library.suspended || library.unavailable || !library.unavailablePackages?.size) {
        this.packageReadRetries.delete(library.path);
        continue;
      }
      const previous = this.packageReadRetries.get(library.path);
      this.packageReadRetries.set(library.path, new Map([...library.unavailablePackages.keys()]
        .map(name => [name, previous?.get(name) ?? MAX_PACKAGE_READ_RETRIES])));
    }
  }

  private runRecoveryRetry(): void {
    this.retryTimer = undefined;
    if (this.disposed || this.runtimeBusy) return;
    this.retryAttempts++;
    this.log(`[Libraries] Recovery retry started: ${this.paths.join(" | ")}`);
    for (const library of this.paths) {
      if (!this.watchers.has(library)) this.watchLibrary(library, true);
      if (this.suspended.has(library) || this.unavailable.has(library)) continue;
      const retries = this.packageReadRetries.get(library);
      if (!retries) continue;
      for (const [name, remaining] of retries) {
        if (remaining <= 0) continue;
        retries.set(name, remaining - 1);
        this.dirtyLibraries.add(library);
      }
    }
    void this.refresh();
  }

  private clearRetry(): void {
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = undefined;
    this.retryDelay = 1000;
    this.retryAttempts = 0;
    this.retryExhausted = false;
  }

  private scheduleRetry(cancelScheduledScan = false): void {
    if (this.disposed) return;
    if (this.runtimeBusy) { this.scanAfterEvaluation = true; return; }
    // Keep already queued events from healthy libraries when a different
    // watcher fails. A failed publication must defer its next retry even
    // when another recovery timer is already armed.
    if (cancelScheduledScan) {
      if (this.timer) clearTimeout(this.timer);
      this.timer = undefined;
    }
    if (this.retryTimer) return;
    if (this.retryAttempts >= MAX_RECOVERY_RETRIES) {
      if (!this.retryExhausted) {
        this.retryExhausted = true;
        this.log(`[Libraries] Automatic recovery stopped after ${MAX_RECOVERY_RETRIES} retries: ${this.paths.join(" | ")}; waiting for a filesystem event or explicit reconfiguration`);
      }
      return;
    }
    this.log(`[Libraries] Recovery retry scheduled in ${this.retryDelay / 1000}s: ${this.paths.join(" | ")}`);
    this.retryTimer = setTimeout(() => this.runRecoveryRetry(), this.retryDelay);
    this.retryDelay = Math.min(this.retryDelay * 2, 30000);
    this.retryTimer.unref();
  }

  dispose(): void {
    this.disposed = true;
    this.revision++;
    this.options.onInvalidated?.();
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    this.clearRetry();
    for (const watcher of this.watchers.values()) watcher.close();
    this.watchers.clear();
    this.unconfirmedLibraries.clear();
    this.entryMonitor.dispose();
    this.pins.clear();
    this.reviews.clear();
    this.suspended.clear();
    this.unavailable.clear();
    this.packageReadRetries.clear();
    this.lockedLibraries.clear();
    this.candidates.clear();
    this.libraryRevisions.clear();
    this.scans.clear();
    this.publicationChecks.clear();
  }

  rescan(): Promise<void> {
    this.clearRetry();
    for (const library of this.paths) {
      if (!this.watchers.has(library) && !this.suspended.has(library)) this.watchLibrary(library, true);
      this.dirtyLibraries.add(library);
    }
    return this.refresh();
  }

  refresh(): Promise<void> {
    if (this.disposed) return Promise.resolve();
    if (this.runtimeBusy) { this.scanAfterEvaluation = true; return Promise.resolve(); }
    if (this.pending) return this.pending;
    const revision = this.revision;
    const dirty = new Set(this.dirtyLibraries);
    const unconfirmed = new Set(this.unconfirmedLibraries);
    this.dirtyLibraries.clear();
    this.unconfirmedLibraries.clear();
    let failed = false;
    const request = this.scan(revision, dirty, unconfirmed).then(() => {
      if (this.disposed || revision !== this.revision) return;
      if (this.hasPackageReadRetries()) {
        this.scheduleRetry();
      } else if (this.paths.every(library => this.watchers.has(library) || this.suspended.has(library)) &&
          !this.dirtyLibraries.size && !this.unconfirmedLibraries.size && !this.unavailable.size) {
        if (this.retryDelay > 1000 && this.libraries.every(library =>
          !library.unavailable && !library.suspended && !library.unavailablePackages?.size)) {
          this.log(`[Libraries] Recovery complete; retries stopped: ${this.paths.join(" | ")}`);
        }
        this.clearRetry();
      }
    }).catch(error => {
      if (error instanceof InventoryPublicationDeferred) {
        if (!this.disposed && revision === this.revision) {
          for (const library of dirty) this.dirtyLibraries.add(library);
          for (const library of unconfirmed) this.unconfirmedLibraries.add(library);
          this.schedule(250);
        }
        return;
      }
      failed = true;
      if (!this.disposed && revision === this.revision) {
        for (const library of dirty) this.dirtyLibraries.add(library);
        for (const library of unconfirmed) this.unconfirmedLibraries.add(library);
        this.log(`[Libraries] Could not refresh package inventory: ${this.paths.join(" | ")} - ${String(error)}`);
        this.scheduleRetry(true);
      }
    }).finally(() => {
      if (this.pending === request) this.pending = undefined;
      // The scan consumed these events before a newer library order arrived.
      // Replay them for paths still in the search order; otherwise the next
      // scan could reuse stale package metadata without another filesystem event.
      if (!this.disposed && revision !== this.revision) {
        const active = new Set(this.paths);
        for (const library of dirty) {
          if (active.has(library)) this.dirtyLibraries.add(library);
        }
        for (const library of unconfirmed) {
          if (active.has(library)) this.unconfirmedLibraries.add(library);
        }
        this.schedule(0);
      } else if (!this.disposed && !failed && !this.timer &&
          (this.dirtyLibraries.size || this.unconfirmedLibraries.size)) {
        // The normal timer may have fired while this scan was still pending.
        // Re-arm it independently of unrelated watcher or metadata recovery.
        this.schedule(250);
      }
    });
    this.pending = request;
    return request;
  }

  private schedule(delay: number): void {
    // Event-driven scans for healthy libraries must not wait for an unrelated
    // library watcher or failed publish to exhaust its recovery backoff.
    if (this.disposed) return;
    if (this.runtimeBusy) { this.scanAfterEvaluation = true; return; }
    // Keep the earliest deadline so continuing notifications cannot starve a scan.
    const due = Date.now() + delay;
    if (this.timer && this.timerDue <= due) return;
    if (this.timer) clearTimeout(this.timer);
    this.timerDue = due;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.refresh();
    }, delay);
    this.timer.unref();
  }

  private async hasInstalledPackagesChanged(library: string, previous: LibraryInventory, isCurrent: () => boolean): Promise<boolean> {
    try {
      if (!isCurrent()) return true;
      const pin = this.libraryTarget(library);
      if (!pin) return true;
      const entries = await readBoundedDirectory(pin.root, isCurrent,
        async () => await this.libraryTargetAsync(library, isCurrent) === pin);
      if (!entries || !isCurrent() || this.libraryTarget(library) !== pin) return true;
      if (entries.some(entry => entry.isDirectory() && /^00LOCK(?:-[A-Za-z][A-Za-z0-9.]*)?$/.test(entry.name))) return true;
      if (previous.deferred?.size) return true;
      const names = entries.filter(entry => (entry.isDirectory() || entry.isSymbolicLink()) &&
        /^[A-Za-z][A-Za-z0-9.]*$/.test(entry.name)).map(entry => entry.name);
      if (names.length !== previous.packages.size + (previous.unmonitored?.size ?? 0)) return true;
      // lstat observes a linked package entry without reading its destination.
      // A link replacement changes its own identity and invalidates metadata.
      for (let index = 0; index < names.length; index++) {
        if (index % 8 === 0) await yieldLibraryWork();
        if (!isCurrent()) return true;
        const name = names[index];
        const installed = previous.packages.get(name);
        const current = await this.inspectPackage(library, name, isCurrent);
        if (previous.unmonitored?.has(name)) {
          if (current) return true; // An unsafe installation became ordinary.
        } else if (!installed || !current || current.identity !== installed.identity) {
          return true;
        }
      }
      return !isCurrent() || this.libraryTarget(library) === undefined;
    } catch {
      // A missing or transient directory must take the normal recovery path.
      return true;
    }
  }

  private retainedLibrary(library: string, previous: LibraryInventory | undefined,
    state: "suspended" | "unavailable", revalidating = false): LibraryInventory {
    return { path: library, root: this.pins.get(library)?.root,
      packages: new Map(previous?.packages), deferred: new Map(previous?.deferred),
      unmonitored: new Set(previous?.unmonitored), unavailablePackages: new Map(previous?.unavailablePackages),
      initializing: previous?.initializing ?? !previous, locked: previous?.locked, [state]: true,
      revalidating: state === "unavailable" && revalidating && !this.unavailable.has(library) };
  }

  private async scanLibrary(library: string, dirty: Set<string>, unconfirmed: Set<string>,
    isCurrent: () => boolean): Promise<LibraryInventory | undefined> {
    if (!isCurrent()) return;
    const previous = this.libraries.find(item => item.path === library);
    if (previous && !dirty.has(library) && !previous.unavailable) {
      if (!unconfirmed.has(library) ||
          !(await this.hasInstalledPackagesChanged(library, previous, isCurrent))) {
        return previous;
      }
      if (!isCurrent()) return;
      dirty.add(library);
    }
    // A pinned root can be temporarily inaccessible on a network share.
    // Do not turn read failures into package removals or force LSP restarts.
    try {
      if (!previous) this.log(`[Libraries] Scanning folder: ${library}`);
      const originalTarget = this.libraryTarget(library);
      if (originalTarget === undefined) {
        return this.retainedLibrary(library, previous, "suspended");
      }
      const validate = async () => await this.libraryTargetAsync(library, isCurrent) === originalTarget;
      const entries = await readBoundedDirectory(originalTarget.root, isCurrent, validate);
      if (!entries || !isCurrent() || this.libraryTarget(library) !== originalTarget) return;
      const locked = await this.installationLocks(originalTarget.root, entries, isCurrent, validate);
      if (!isCurrent() || this.libraryTarget(library) !== originalTarget) return;
      // The package entry may be a symlink (renv/uvr). Record its lstat
      // identity, but never traverse, read or watch its target from here.
      const unmonitored = new Set<string>();
      const unavailablePackages = new Map<string, string>();
      if (locked.size) {
        if (!this.lockedLibraries.has(library)) this.log(`[Libraries] Scan deferred: installation lock present - ${library}`);
        this.lockedLibraries.add(library);
      } else this.lockedLibraries.delete(library);
      const deferred = new Map<string, string[]>();
      const libraryRoot = originalTarget.root;
      const defer = (name: string) => {
        const old = previous?.packages.get(name);
        const paths = new Set(previous?.deferred?.get(name));
        paths.add(path.join(library, name));
        paths.add(path.join(libraryRoot, name));
        if (old?.target) paths.add(old.target);
        deferred.set(name, [...paths].sort());
        return old;
      };
      // Bound retained lock/read-failure state across scans as well as each
      // directory listing. Stop before building an oversized reconciliation.
      const names = new Set<string>();
      const addNames = (values: Iterable<string>) => {
        for (const name of values) {
          names.add(name);
          if (names.size > MAX_DIRECTORY_ENTRIES) throw new PackageRecordLimitError(libraryRoot);
        }
      };
      addNames(entries.filter(entry => (entry.isDirectory() || entry.isSymbolicLink()) &&
        /^[A-Za-z][A-Za-z0-9.]*$/.test(entry.name)).map(entry => entry.name));
      addNames([...locked].filter(name => name !== "*"));
      if (locked.has("*")) {
        addNames(previous?.packages.keys() ?? []);
        addNames(previous?.deferred?.keys() ?? []);
        addNames(previous?.unavailablePackages?.keys() ?? []);
        addNames(previous?.unmonitored ?? []);
      }
      const orderedNames = [...names].sort();
      const packages = new Map<string, PackageInstallation>();
      for (let offset = 0; offset < orderedNames.length; offset += 8) {
        await yieldLibraryWork();
        if (!isCurrent()) return;
        const batch = await Promise.all(orderedNames.slice(offset, offset + 8).map(async name => {
          const old = previous?.packages.get(name);
          if (locked.has("*") || locked.has(name)) {
            if (previous?.unmonitored?.has(name)) unmonitored.add(name);
            const failure = previous?.unavailablePackages?.get(name);
            if (failure !== undefined) unavailablePackages.set(name, failure);
            return defer(name);
          }
          try {
            const item = await this.observePackage(library, name, old, isCurrent);
            if (item === null) unmonitored.add(name);
            return item;
          } catch (error) {
            if (!isCurrent()) return undefined;
            // An unreadable package is not evidence of removal. Keep its
            // last verified installation and defer reconciliation of this
            // path, without losing observations of healthy siblings.
            unavailablePackages.set(name, String(error));
            return defer(name);
          }
        }));
        for (const item of batch) if (item) packages.set(item.name, item);
      }
      // Re-validate after asynchronous reads before publishing observations.
      if (!isCurrent() || this.libraryTarget(library) !== originalTarget) return;
      if (this.unavailable.delete(library)) {
        this.log(`[Libraries] Monitoring restored: ${library}`);
        this.entryMonitor.add(library, originalTarget);
        if (!isCurrent()) return;
      }
      return { path: library, root: libraryRoot, packages, unmonitored, unavailablePackages, locked: locked.has("*"),
        deferred: new Map([...deferred].sort(([a], [b]) => a.localeCompare(b))) };
    } catch (error) {
      if (!isCurrent()) return;
      if (error instanceof DirectoryEntryLimitError || error instanceof PackageRecordLimitError) {
        // Refuse a too-broad root instead of repeatedly enumerating an
        // entire network share or home directory in recovery retries.
        this.suspended.add(library);
        this.unavailable.delete(library);
        this.packageReadRetries.delete(library);
        this.watchers.get(library)?.close();
        this.watchers.delete(library);
        this.entryMonitor.remove(library);
        const reason = error instanceof PackageRecordLimitError ? error.message
          : `directory exceeds ${MAX_DIRECTORY_ENTRIES} entries: ${error.directory}`;
        this.log(`[Libraries] Monitoring suspended: ${library} - ${reason}; narrow the configured root and reconfigure`);
        return this.retainedLibrary(library, previous, "suspended");
      }
      if (this.suspended.has(library)) {
        return this.retainedLibrary(library, previous, "suspended");
      }
      // ENOENT from an asynchronous read is not proof of identity change;
      // validate the pinned ancestry again before deciding how to recover.
      try { this.libraryTarget(library); } catch { /* Temporarily unavailable. */ }
      if (!isCurrent()) return;
      if (!this.unavailable.has(library)) {
        const reason = error instanceof Error ? error.message : String(error);
        this.log(`[Libraries] Monitoring temporarily unavailable: ${library} - ${reason}; keeping last verified state`);
      }
      this.unavailable.add(library);
      this.scheduleRetry();
      return this.retainedLibrary(library, previous, "unavailable");
    }
  }

  private async scanLibraryBounded(library: string, revision: number, dirty: Set<string>,
    unconfirmed: Set<string>): Promise<LibraryInventory> {
    const eventRevision = this.libraryRevisions.get(library) ?? 0;
    let task = this.scans.get(library);
    const current = () => !this.disposed && this.revision === revision &&
      (this.libraryRevisions.get(library) ?? 0) === eventRevision;
    const retained = () => this.retainedLibrary(library,
      this.libraries.find(item => item.path === library), this.suspended.has(library) ? "suspended" : "unavailable");
    if (task?.complete) {
      this.scans.delete(library);
      if (task.revision === revision && task.eventRevision === eventRevision && task.result) return task.result;
      task = undefined;
    }
    // An outstanding read keeps its slot until the OS operation actually ends.
    if (task) return { ...retained(), pending: true };
    let detached = false;
    task = { revision, eventRevision, complete: false,
      promise: this.scanLibrary(library, dirty, unconfirmed, current) };
    const active = task;
    this.scans.set(library, active);
    active.promise = active.promise.then(result => {
      active.result = result;
      active.complete = true;
      if (detached) {
        if (!this.disposed && this.paths.includes(library)) {
          this.dirtyLibraries.add(library);
          this.schedule(0);
        } else this.scans.delete(library);
      }
      return result;
    });
    let timer: NodeJS.Timeout | undefined;
    try {
      const result = await Promise.race([active.promise, new Promise<undefined>(resolve => {
        timer = setTimeout(() => resolve(undefined), LIBRARY_SCAN_WAIT_MS);
        timer.unref();
      })]);
      if (active.complete) this.scans.delete(library);
      else detached = true;
      return result ?? { ...retained(), pending: !active.complete };
    } finally { if (timer) clearTimeout(timer); }
  }

  private async scan(revision: number, dirty: Set<string>,
    unconfirmed: Set<string> = new Set()): Promise<void> {
    let libraries: LibraryInventory[] = [];
    const isCurrent = () => !this.disposed && revision === this.revision;
    const eventRevisions = new Map(this.paths.map(library => [library, this.libraryRevisions.get(library) ?? 0]));
    libraries.push(...await Promise.all(this.paths.map(library =>
      this.scanLibraryBounded(library, revision, dirty, unconfirmed))));
    if (!isCurrent()) return;
    // Cached inventories also need a valid pin before automatic publication.
    // An unrelated library event may arrive before the changed ancestor's event.
    for (let index = 0; index < libraries.length; index++) {
      const item = libraries[index];
      if (item.suspended || item.unavailable) continue;
      try {
        if (!this.libraryTarget(item.path)) {
          libraries[index] = this.retainedLibrary(item.path,
            this.libraries.find(previous => previous.path === item.path), "suspended");
        }
      } catch {
        libraries[index] = this.retainedLibrary(item.path,
          this.libraries.find(previous => previous.path === item.path), "unavailable");
        this.dirtyLibraries.add(item.path);
        this.scheduleRetry();
      }
    }
    // Confirm each library independently. New events invalidate only that
    // library's observation; healthy siblings can complete their two scans.
    let verified = 0;
    const unsettled = new Set<string>();
    for (let index = 0; index < libraries.length; index++) {
      const observed = libraries[index];
      const previous = this.libraries.find(item => item.path === observed.path);
      if (observed.pending) {
        unsettled.add(observed.path);
        libraries[index] = previous ?? this.retainedLibrary(observed.path, undefined, "unavailable");
        continue;
      }
      const signature = librarySignature(observed);
      const interrupted = this.dirtyLibraries.has(observed.path) || this.unconfirmedLibraries.has(observed.path);
      if (interrupted) this.candidates.delete(observed.path);
      else if (!this.initialized || (previous && signature === librarySignature(previous)) ||
          this.candidates.get(observed.path) === signature) {
        this.candidates.delete(observed.path);
        verified++;
        continue;
      } else this.candidates.set(observed.path, signature);
      this.dirtyLibraries.add(observed.path);
      unsettled.add(observed.path);
      // Until a new root settles, exclude its loaded namespaces from refresh.
      libraries[index] = previous ?? { path: observed.path, root: observed.root, packages: new Map(), unavailable: true, initializing: true, revalidating: true };
    }
    if (this.dirtyLibraries.size || this.unconfirmedLibraries.size) this.schedule(250);

    if (!this.initialized && libraries.length && !verified) return;

    // Lock transitions also need publication even when no package was observed.
    if (this.initialized && (!this.options.publishUnchanged || unsettled.size > 0) && JSON.stringify(libraries.map(librarySignature)) ===
        JSON.stringify(this.libraries.map(librarySignature))) return;
    // A sibling's publication must not reconcile a changing/locked root using
    // its older observations. Keep its verified entries and defer its namespaces.
    for (let index = 0; index < libraries.length; index++) {
      if (unsettled.has(libraries[index].path)) libraries[index] = { ...libraries[index], unavailable: true,
        revalidating: !this.unavailable.has(libraries[index].path) && !libraries[index].suspended };
    }

    const revalidate = async (validatePins = true): Promise<PackageInventoryChange> => {
      libraries = await Promise.all(libraries.map(async library => {
        if (library.suspended || library.unavailable) return library;
        const current = () => isCurrent() &&
          (this.libraryRevisions.get(library.path) ?? 0) === eventRevisions.get(library.path);
        if (current() && (!validatePins || await this.checkPublicationPin(library.path, current)) && current()) return library;
        const superseded = !current();
        this.candidates.delete(library.path);
        if (!this.disposed && this.paths.includes(library.path)) {
          this.dirtyLibraries.add(library.path);
          if (superseded) this.schedule(250);
          else this.scheduleRetry();
        }
        return this.retainedLibrary(library.path, this.libraries.find(item => item.path === library.path),
          this.suspended.has(library.path) ? "suspended" : "unavailable", superseded);
      }));
      const snapshot = libraries;
      publication = this.publication(snapshot, () => isCurrent() && snapshot.every(library =>
        library.suspended || library.unavailable ||
        (this.libraryRevisions.get(library.path) ?? 0) === eventRevisions.get(library.path)), revalidate);
      return publication;
    };
    let publication: PackageInventoryChange;
    await this.onChange(await revalidate(false));
    if (!publication!.isCurrent()) {
      // A request may have been cancelled after consuming several libraries'
      // events. Replay every uncommitted observation, including quiet siblings.
      for (const library of publication!.libraries) {
        if (!library.suspended && !library.unavailable) this.dirtyLibraries.add(library.path);
      }
      this.schedule(250);
      return;
    }
    libraries = publication!.libraries;
    const { packages } = publication!;
    this.updatePackageReadRetries(libraries);
    if (this.options.reportInventory !== false) reportPackageInventory(publication!, this.libraries, this.packages, this.initialized, this.log, this.reportState);
    this.libraries = libraries;
    this.packages = packages;
    this.initialized = true;
  }

  private async checkPublicationPin(library: string, isCurrent: () => boolean): Promise<boolean> {
    // Completed background checks are consumed once while their pin and event
    // revisions remain current. Slow checks can finish without blocking siblings.
    const previous = this.publicationChecks.get(library);
    if (previous) {
      if (!previous.complete) return false;
      this.publicationChecks.delete(library);
      if (previous.current() && previous.result) {
        // Preparation may have replaced a root without delivering an event
        // since the background check finished. Reuse needs a fresh identity
        // guard, just like the cached inventory path before publication.
        try { return !!this.libraryTarget(library) && isCurrent(); }
        catch { return false; }
      }
    }
    const pin = this.pins.get(library);
    const current = () => isCurrent() && this.pins.get(library) === pin;
    let detached = false;
    const task = { current, complete: false, result: false, promise: Promise.resolve(false) };
    task.promise = this.libraryTargetAsync(library, current).then(result => !!result, () => false).then(result => {
      task.complete = true;
      task.result = result;
      if (detached) {
        if (!this.disposed && this.paths.includes(library)) {
          this.dirtyLibraries.add(library);
          this.schedule(0);
        } else this.publicationChecks.delete(library);
      }
      return result;
    });
    this.publicationChecks.set(library, task);
    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([task.promise, new Promise<boolean>(resolve => {
        timer = setTimeout(() => { detached = true; resolve(false); }, LIBRARY_SCAN_WAIT_MS);
        timer.unref();
      })]);
    } finally {
      if (timer) clearTimeout(timer);
      if (!detached && this.publicationChecks.get(library) === task) this.publicationChecks.delete(library);
    }
  }

  private publication(libraries: LibraryInventory[], isCurrent: () => boolean,
    revalidate: (validatePins?: boolean) => Promise<PackageInventoryChange>): PackageInventoryChange {
    return packageInventoryPublication(libraries, this.libraries, this.packages, this.initialized, isCurrent, revalidate);
  }

  private async inspectPackage(library: string, name: string, isCurrent: () => boolean): Promise<InstallationIdentity | null | undefined> {
    if (!isCurrent()) return undefined;
    const pin = this.libraryTarget(library);
    if (!pin) return undefined;
    return inspectInstallation(path.join(pin.root, name),
      () => isCurrent() && this.libraryTarget(library) === pin);
  }

  private async observePackage(library: string, name: string, previous: PackageInstallation | undefined,
    isCurrent: () => boolean): Promise<PackageInstallation | null | undefined> {
    const current = await this.inspectPackage(library, name, isCurrent);
    if (!isCurrent()) return undefined;
    if (!current) return current;
    if (previous?.identity === current.identity) return previous;
    return { name, path: path.join(library, name), target: current.directory, identity: current.identity,
      ...(current.linked ? { linked: true } : {}) };
  }
}

/** Watch the library and its immediate ordinary package directories.
 * Each OS watch is non-recursive; package contents and links are not traversed. */
class PackageDirectoryWatcher extends EventEmitter {
  private readonly directories = new Map<string, { watcher: fs.FSWatcher; identity: string }>();
  private readonly failedPackages = new Map<string, { attempts: number; nextAttemptAt?: number }>();
  private static readonly retryDelays = [1000, 2000, 4000, 8000, 16000] as const;
  private timer: NodeJS.Timeout | undefined;
  private packageRetryTimer: NodeJS.Timeout | undefined;
  private closed = false;
  private limitation: string | undefined;
  private refreshPending = false;
  private refreshPromise: Promise<void> | undefined;
  private revision = 0;

  constructor(private readonly root: string, private readonly rootIsValid: () => boolean,
    private readonly validateRoot: (isCurrent: () => boolean) => Promise<boolean>,
    onChange: (event: string, filename?: string) => void,
    private readonly onLimited?: (message: string) => void, private paused = false,
    private readonly onWork: (running: boolean) => void = () => {}) {
    super();
    this.on("change", onChange);
    try {
      if (!this.watchDirectory(this.root)) throw new Error("Library directory disappeared during watch setup");
      this.scheduleRefresh(0);
    }
    catch (error) { this.close(); throw error; }
  }

  setPaused(paused: boolean): void {
    if (this.closed || this.paused === paused) return;
    this.paused = paused;
    this.revision++;
    if (paused) {
      if (this.refreshPromise) this.refreshPending = true;
      if (this.timer) { clearTimeout(this.timer); this.timer = undefined; this.refreshPending = true; }
      if (this.packageRetryTimer) clearTimeout(this.packageRetryTimer);
      this.packageRetryTimer = undefined;
    } else {
      if (this.refreshPending) {
        this.scheduleRefresh();
      }
      this.schedulePackageRetry();
    }
  }

  private scheduleRefresh(delay = 50): void {
    if (this.closed) return;
    this.refreshPending = true;
    if (this.timer || this.refreshPromise || this.paused) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.refreshPending = false;
      const revision = this.revision;
      this.onWork(true);
      const request = this.refresh(revision).catch(error => {
        if (!this.closed && revision === this.revision) this.emit("error", error);
      }).finally(() => {
        this.onWork(false);
        if (this.refreshPromise === request) this.refreshPromise = undefined;
        if (this.refreshPending) this.scheduleRefresh();
      });
      this.refreshPromise = request;
    }, delay);
    this.timer.unref();
  }

  close(): void {
    this.closed = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    if (this.packageRetryTimer) clearTimeout(this.packageRetryTimer);
    this.packageRetryTimer = undefined;
    this.failedPackages.clear();
    for (const directory of this.directories.keys()) this.closeDirectory(directory);
  }

  private closeDirectory(directory: string): void {
    const current = this.directories.get(directory);
    this.directories.delete(directory);
    current?.watcher.close();
  }

  private failPackage(directory: string, error: unknown): void {
    this.closeDirectory(directory);
    if (this.closed || this.failedPackages.has(directory)) return;
    this.failedPackages.set(directory, { attempts: 0,
      nextAttemptAt: Date.now() + PackageDirectoryWatcher.retryDelays[0] });
    this.onLimited?.(`package watcher unavailable: ${directory} (${String(error)})`);
  }

  private watchDirectory(directory: string): boolean {
    if (this.closed || !this.rootIsValid()) return false;
    let stat: fs.Stats;
    try { stat = fs.lstatSync(directory); }
    catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTDIR") throw error;
      this.closeDirectory(directory);
      return false;
    }
    if (!stat.isDirectory()) {
      this.closeDirectory(directory);
      return false;
    }
    const identity = JSON.stringify([stat.dev, stat.ino || stat.birthtimeMs]);
    if (this.directories.get(directory)?.identity === identity) return true;
    this.closeDirectory(directory);
    if (this.closed || !this.rootIsValid()) return false;
    const watcher = fs.watch(directory, { persistent: false, recursive: false }, (event, filename) => {
      if (this.closed || this.directories.get(directory)?.watcher !== watcher) return;
      const file = filename ? path.join(directory, String(filename)) : directory;
      const relative = path.relative(this.root, file);
      if (relative === ".." || relative.startsWith(".." + path.sep) || path.isAbsolute(relative)) return;
      if (relative.split(path.sep).length > 2) return;
      this.emit("change", event, relative);
      // Only root notifications can change the set of immediate package
      // directories. Coalesce bursts before reconciling that set.
      if (directory === this.root) this.scheduleRefresh();
    });
    watcher.on("error", error => {
      if (this.closed || this.directories.get(directory)?.watcher !== watcher) return;
      if (directory === this.root) {
        this.emit("error", error);
      } else {
        this.failPackage(directory, error);
        this.emit("change", "change", path.relative(this.root, directory));
        this.schedulePackageRetry();
      }
    });
    // Reject a replacement between lstat and fs.watch. Node's path-based
    // API cannot remove the race entirely, but must not retain a watch on
    // a new link or directory identity.
    try {
      if (this.closed || !this.rootIsValid()) { watcher.close(); return false; }
      const confirmed = fs.lstatSync(directory);
      if (!confirmed.isDirectory() ||
          JSON.stringify([confirmed.dev, confirmed.ino || confirmed.birthtimeMs]) !== identity) {
        throw new Error("Watched directory identity changed during setup");
      }
    } catch (error) { watcher.close(); throw error; }
    this.directories.set(directory, { watcher, identity });
    return true;
  }

  private watchPackage(directory: string): void {
    const previous = this.directories.get(directory);
    try {
      this.watchDirectory(directory);
    } catch (error) {
      this.failPackage(directory, error);
      return;
    }
    // Either the ordinary watch has been restored, or this entry no longer
    // needs one. Check for changes that may have occurred during the gap.
    if (this.failedPackages.delete(directory)) {
      this.emit("change", "rename", path.relative(this.root, directory));
    } else if (this.directories.get(directory) !== previous) {
      // Asynchronous setup can finish after inventory publication. Recheck
      // metadata changed before a new or replacement watch became active.
      this.emit("change", "change", path.relative(this.root, directory));
    }
  }

  private schedulePackageRetry(): void {
    if (this.packageRetryTimer) clearTimeout(this.packageRetryTimer);
    this.packageRetryTimer = undefined;
    if (this.closed || this.paused) return;
    const due = [...this.failedPackages.values()].map(failure => failure.nextAttemptAt)
      .filter((value): value is number => value !== undefined);
    if (!due.length) return;
    this.packageRetryTimer = setTimeout(() => this.retryPackages(), Math.max(0, Math.min(...due) - Date.now()));
    this.packageRetryTimer.unref();
  }

  private retryPackages(): void {
    this.packageRetryTimer = undefined;
    if (this.closed || this.paused) return;
    this.onWork(true);
    try {
      const now = Date.now();
      for (const [directory, failure] of this.failedPackages) {
        if (failure.nextAttemptAt === undefined || failure.nextAttemptAt > now) continue;
        // A retry must not traverse a changed or unverified library root.
        if (!this.rootIsValid() || this.closed) return;
        failure.attempts++;
        failure.nextAttemptAt = failure.attempts < PackageDirectoryWatcher.retryDelays.length
          ? now + PackageDirectoryWatcher.retryDelays[failure.attempts] : undefined;
        this.watchPackage(directory);
      }
      if (this.rootIsValid() && !this.closed) this.schedulePackageRetry();
    } catch (error) { if (!this.closed) this.emit("error", error); }
    finally { this.onWork(false); }
  }

  private async refresh(revision: number): Promise<void> {
    const current = () => !this.closed && !this.paused && revision === this.revision;
    const isCurrent = () => current() && this.rootIsValid();
    if (!isCurrent()) return;
    if (!this.watchDirectory(this.root)) throw new Error("Library directory disappeared during watch setup");
    let entries: fs.Dirent[] | undefined;
    let limited: string | undefined;
    try { entries = await readBoundedDirectory(this.root, current, () => this.validateRoot(current)); }
    catch (error) {
      // Inventory publication suspends over-limit roots. Keep only the root
      // watch until that scan completes; I/O failures use watcher recovery.
      if (!(error instanceof DirectoryEntryLimitError)) throw error;
      limited = `library entry budget (${MAX_DIRECTORY_ENTRIES}) exceeded`;
    }
    if (!isCurrent()) return;
    const present = new Set<string>([this.root]);
    if (entries) {
      // Select a stable, bounded subset of ordinary directories. Failed
      // candidates still count toward the budget; do not expand the set.
      for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
        if (!entry.isDirectory() || entry.isSymbolicLink() ||
            !/^[A-Za-z][A-Za-z0-9.]*$/.test(entry.name)) continue;
        if (present.size > MAX_PACKAGE_WATCHES_PER_LIBRARY) {
          limited = `package watcher budget (${MAX_PACKAGE_WATCHES_PER_LIBRARY}) reached`;
          break;
        }
        const directory = path.join(this.root, entry.name);
        present.add(directory);
        if (!isCurrent()) return;
        this.watchPackage(directory);
      }
    }
    if (!isCurrent()) return;
    if (limited !== this.limitation) {
      this.limitation = limited;
      if (limited) this.onLimited?.(limited);
    }
    for (const directory of this.directories.keys()) {
      if (!present.has(directory)) this.closeDirectory(directory);
    }
    for (const directory of this.failedPackages.keys()) {
      if (!present.has(directory)) this.failedPackages.delete(directory);
    }
    // Five timed attempts per failed package, then only root notifications
    // can retry it. No periodic polling when healthy or after exhaustion.
    this.schedulePackageRetry();
  }
}

/** Combine independently verified libraries in the configured search order. */
export function packageInventoryPublication(libraries: LibraryInventory[], previousLibraries: LibraryInventory[],
  previousPackages: Map<string, PackageInstallation>, initialized: boolean, isCurrent: () => boolean,
  revalidate: (validatePins?: boolean) => Promise<PackageInventoryChange>): PackageInventoryChange {
    const packages = new Map<string, PackageInstallation>();
    const unmonitored = new Set<string>();
    let unknown = false;
    for (const library of libraries) {
      if ((library.suspended || library.unavailable) && library.initializing) unknown = true;
      // An unreadable higher-priority entry still occupies its search-order
      // position, even if it has never been successfully inventoried.
      for (const name of library.unavailablePackages?.keys() ?? []) {
        if (packages.has(name) || unmonitored.has(name)) continue;
        const old = library.packages.get(name);
        if (old) packages.set(name, old);
        unmonitored.add(name);
      }
      for (const name of library.unmonitored ?? []) if (!packages.has(name)) unmonitored.add(name);
      for (const [name, item] of library.packages) {
        if (!packages.has(name) && !unmonitored.has(name)) {
          if (unknown) unmonitored.add(name);
          else packages.set(name, item);
        }
      }
    }
    for (const name of unmonitored) {
      const previous = previousPackages.get(name);
      if (!packages.has(name) && previous) packages.set(name, previous);
    }
    // Retain the selected copy for display/precedence, but never ask the LSP
    // to compare or reload a namespace based on a suspended physical root.
    for (const library of libraries) {
      if (!library.suspended && !library.unavailable) continue;
      for (const [name, item] of library.packages) {
        if (packages.get(name) === item) unmonitored.add(name);
      }
    }
    // A baseline can become selectable after an earlier library finishes
    // discovery. Both new baselines and already observed unchanged entries
    // preserve pending completion when they first enter the selected map.
    const baselineEntries = new Set(libraries.flatMap(library => {
      const previous = previousLibraries.find(row => row.path === library.path);
      return [...library.packages.values()].filter(item => !previous || previous.initializing ||
        previous.packages.get(item.name)?.identity === item.identity);
    }));
    const changed = [...new Set([...previousPackages.keys(), ...packages.keys()])].filter(name =>
      !unmonitored.has(name) && previousPackages.get(name)?.identity !== packages.get(name)?.identity &&
      (previousPackages.has(name) || !baselineEntries.has(packages.get(name)!)));
    const changedInstallationPaths = new Set<string>();
    for (const library of libraries) {
      if (library.suspended || library.unavailable) continue;
      const previous = previousLibraries.find(item => item.path === library.path);
      if (!previous || previous.initializing) continue;
      for (const name of new Set([...previous.packages.keys(), ...library.packages.keys()])) {
        if (library.deferred?.has(name) || library.unmonitored?.has(name)) continue;
        const before = previous.packages.get(name), after = library.packages.get(name);
        if (before?.identity === after?.identity) continue;
        if (before) changedInstallationPaths.add(before.target);
        if (after) changedInstallationPaths.add(after.target);
      }
    }
    const unmonitoredRoots = libraries.filter(library => library.suspended || library.unavailable)
      .flatMap(library => [library.path, library.root ?? library.path]);
    return { libraries, packages, unmonitored: [...unmonitored], unmonitoredRoots,
      changed: initialized ? changed : [],
      changedInstallationPaths: initialized ? [...changedInstallationPaths] : [], isCurrent, revalidate };
}

/** Report the combined search order and selected copies after publication. */
export function reportPackageInventory(change: PackageInventoryChange, previousLibraries: LibraryInventory[],
  previousPackages: Map<string, PackageInstallation>, initialized: boolean, log: (message: string) => void,
  state: PackageInventoryReportState): void {
    const { libraries, packages, changed } = change;
    const unmonitored = new Set(change.unmonitored);
    const changedInstallationPaths = new Set(change.changedInstallationPaths);

    for (const library of libraries) {
      if (library.suspended || library.unavailable) continue;
      const previous = previousLibraries.find(item => item.path === library.path);
      for (const [name, reason] of library.unavailablePackages ?? []) {
        if (!previous?.unavailablePackages?.has(name)) {
          log(`[Packages] Metadata temporarily unavailable: ${name} - ${library.path} (${reason}); keeping last verified state`);
        }
      }
      for (const name of previous?.unavailablePackages?.keys() ?? []) {
        if (!library.unavailablePackages?.has(name) && library.packages.has(name)) {
          log(`[Packages] Metadata restored: ${name} - ${library.path}`);
        }
      }
    }

    if (initialized) {
      for (const library of previousLibraries) {
        const next = libraries.find(item => item.path === library.path);
        for (const [name, item] of library.packages) {
          if (!next?.packages.has(name)) {
            if (next?.unmonitored?.has(name)) {
              log(`[Packages] Monitoring skipped: ${name} - installation contains links`);
              continue;
            }
            log(`[Packages] Removed copy: ${name} - ${item.path}`);
            const active = packages.get(name);
            if (active && active.identity === previousPackages.get(name)?.identity) {
              log(`[Packages] Earlier library copy unchanged: ${name} - ${active.path}`);
            }
          }
        }
      }
      for (const library of libraries) {
        const baseline = previousLibraries.find(item => item.path === library.path);
        // Independent workers establish their initial inventories at different
        // times. Discovery establishes a baseline for this library only.
        if (!baseline || baseline.initializing) continue;
        const previous = baseline.packages;
        for (const [name, item] of library.packages) {
          const old = previous?.get(name);
          if (!old) log(`[Packages] Added: ${name} - ${item.path}`);
          else if (old.identity !== item.identity) {
            log(`[Packages] Updated: ${name} - ${item.path}`);
          }
        }
      }
      for (const [name, old] of previousPackages) {
        if (unmonitored.has(name)) continue;
        const next = packages.get(name);
        if (!next) log(`[Packages] Removed: ${name} - no copies remain in active libraries`);
        else if (next.path !== old.path) {
          const retained = libraries.some(library => library.packages.get(name)?.path === old.path);
          log(`[Packages] ${retained ? "First library copy changed" : "Remaining library copy"}: ${name} - ${next.path}`);
        }
      }
      if (!changed.length && changedInstallationPaths.size) log("[Libraries] First library copies unchanged");
    }
    state.totalsPending ||= changedInstallationPaths.size > 0;
    // Routine worker progress stays internal. A failed initial scan is a
    // settled unavailable state and can be reported alongside healthy roots.
    if (libraries.some(library => library.revalidating ||
        (library.initializing && !library.suspended && !library.unavailable))) return;
    const describe = (library: LibraryInventory): string => {
      const count = `${library.packages.size} ${library.packages.size === 1 ? "package" : "packages"}`;
      if (library.initializing) return `package count unknown (monitoring ${library.suspended ? "suspended" : "unavailable"})`;
      if (library.suspended) return `${count} (last verified; monitoring suspended)`;
      if (library.unavailable) return `${count} (last verified; monitoring unavailable)`;
      return count;
    };
    const paths = libraries.map(library => library.path);
    const monitoring = libraries.map(library => library.suspended ? "suspended" : library.unavailable ? "unavailable" : "active");
    const listingChanged = JSON.stringify(paths) !== JSON.stringify(state.paths) ||
      JSON.stringify(monitoring) !== JSON.stringify(state.monitoring);
    if (listingChanged) {
      log("[Libraries] Search order:");
      libraries.forEach((library, index) => log(
        `  ${index + 1}. ${library.path} - ${describe(library)}`));
    }
    state.paths = paths;
    state.monitoring = monitoring;
    if (listingChanged || state.totalsPending) {
      const total = libraries.reduce((sum, library) => sum + library.packages.size, 0);
      const unavailable = libraries.some(library => library.unavailable || library.suspended);
      log(`[Libraries] ${total} installations; ${packages.size} unique package names` +
        (unavailable ? "; some libraries are not currently monitored" : ""));
      state.totalsPending = false;
    }
}
