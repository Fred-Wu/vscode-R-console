import { parentPort, workerData } from "worker_threads";
import { InventoryPublicationDeferred, PackageInventory, type PackageInventoryChange } from "./packageInventory";
import type { LibraryMonitoringReview } from "./libraryMonitoringNotice";

const port = parentPort!;
let sequence = 0, epoch = 0;
let offer: { id: number; change: PackageInventoryChange; resolve(): void; reject(error: Error): void } | undefined;
let review: { id: number; request: LibraryMonitoringReview } | undefined;
const inventory = new PackageInventory(change => new Promise<void>((resolve, reject) => {
  offer = { id: ++sequence, change, resolve, reject };
  port.postMessage({ type: "offer", id: offer.id, epoch, library: change.libraries[0] });
}), message => port.postMessage({ type: "log", message }), request => {
  review = { id: ++sequence, request };
  const { library, previousRoot, entry, reason } = request;
  port.postMessage({ type: "review", id: review.id, library, previousRoot, entry, reason });
}, { onInvalidated: () => port.postMessage({ type: "invalidate", epoch: ++epoch }),
  reportInventory: false, publishUnchanged: true });

port.on("message", async message => {
  try {
    switch (message.type) {
      case "busy": inventory.setRuntimeBusy(message.busy); return;
      case "refresh":
        // A manual retry also checks quiet libraries after a missed event.
        void inventory.rescan(); return;
      case "ack":
        if (offer && offer.id === message.id) {
          if (message.accepted && offer.change.isCurrent()) offer.resolve();
          else offer.reject(message.failed ? new Error("Inventory reconciliation failed")
            : new InventoryPublicationDeferred("Inventory publication deferred"));
        }
        return;
      case "validate": {
        const active = offer;
        if (!active || active.id !== message.id) throw new Error("Inventory snapshot superseded");
        active.change = await active.change.revalidate!(message.pins);
        if (offer !== active || !active.change.isCurrent()) throw new Error("Inventory snapshot changed");
        port.postMessage({ type: "reply", request: message.request, epoch, library: active.change.libraries[0] });
        return;
      }
      case "review":
      case "approve": {
        const active = review;
        if (!active || active.id !== message.id || !active.request.isCurrent()) throw new Error("Location review expired");
        const value = message.type === "review" ? await active.request.review()
          : await active.request.approve(message.proposal);
        port.postMessage({ type: "reply", request: message.request, value });
        return;
      }
    }
  } catch (error) {
    port.postMessage({ type: "reply", request: message.request, error: String(error) });
  } finally {
    if (message.control !== undefined) port.postMessage({ type: "controlDone", control: message.control });
  }
});
// All filesystem work, including initial pinning and fs.watch registration,
// runs on this library's worker thread.
inventory.setLibraryPaths([workerData.library]);
