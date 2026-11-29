import * as fs from "fs";
import { isMainThread } from "worker_threads";

// Inventory workers perform filesystem calls on their own thread. Async fs
// would share the extension host's libuv pool, including blocked network I/O.
// Main-thread callers of the shared inventory helpers retain asynchronous I/O.
export function libraryLstat(file: fs.PathLike, options: { bigint: true }): Promise<fs.BigIntStats>;
export function libraryLstat(file: fs.PathLike): Promise<fs.Stats>;
export async function libraryLstat(file: fs.PathLike, options?: { bigint: true }): Promise<fs.Stats | fs.BigIntStats> {
  if (isMainThread) return options ? fs.promises.lstat(file, options) : fs.promises.lstat(file);
  return options ? fs.lstatSync(file, options) : fs.lstatSync(file);
}

export async function openLibraryDirectory(directory: string, bufferSize: number):
  Promise<{ read(): Promise<fs.Dirent | null>; close(): Promise<void> }> {
  if (isMainThread) return fs.promises.opendir(directory, { bufferSize });
  const handle = fs.opendirSync(directory, { bufferSize });
  return { read: async () => handle.readSync(), close: async () => handle.closeSync() };
}

/** Let queued control messages and filesystem events run between bounded batches. */
export async function yieldLibraryWork(): Promise<void> {
  if (!isMainThread) await new Promise<void>(resolve => setImmediate(resolve));
}
