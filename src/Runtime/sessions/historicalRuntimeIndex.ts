import * as fs from "fs";
import { visit } from "jsonc-parser/lib/esm/main";
import { SessionFailure } from "./sessionFailure";

export function registryRevision(stat: fs.BigIntStats): string {
  return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(":");
}

type Range = { offset: number; length: number };

/** Byte offsets belong to the exact UTF-8 registry inspected for the picker. */
export class HistoricalRuntimeIndex {
  private readonly ranges = new Map<string, Range>();
  private opening?: Promise<fs.promises.FileHandle>;
  private readers = 0;

  constructor(private readonly file: string, private readonly revision: string, source: string,
    identities: readonly (string | undefined)[]) {
    if (!identities.some(id => id !== undefined)) return;
    let character = 0, byte = 0;
    const byteOffset = (next: number) => {
      byte += Buffer.byteLength(source.slice(character, next), "utf8");
      character = next;
      return byte;
    };
    const rows = new Map<number, Range>();
    let runtime: { row: number; offset: number } | undefined;
    // JSON.parse has already validated the document. Visit only the path to
    // each runtime so nested replay data cannot be mistaken for credentials.
    visit(source, {
      onArrayBegin: (_offset, _length, _line, _column, path) => {
        const keys = path();
        if (keys.length !== 1 || keys[0] !== "sessions") return false;
        rows.clear();
      },
      onArrayEnd: () => {}, // Balance skipped arrays in jsonc-parser's visitor.
      onObjectBegin: (offset, _length, _line, _column, path) => {
        const keys = path();
        if (!keys.length) return;
        const [sessions, row, terminal, field] = keys;
        if (sessions !== "sessions" || typeof row !== "number") return false;
        if (keys.length === 2 || (keys.length === 3 && terminal === "terminal")) return;
        if (keys.length === 4 && terminal === "terminal" && field === "runtime") {
          runtime = { row, offset: byteOffset(offset) };
        }
        return false;
      },
      onObjectEnd: (offset, length) => {
        if (!runtime) return;
        rows.set(runtime.row, { offset: runtime.offset, length: byteOffset(offset + length) - runtime.offset });
        runtime = undefined;
      },
    });
    for (const [row, range] of rows) {
      const id = identities[row];
      if (id !== undefined && !this.ranges.has(id)) this.ranges.set(id, range);
    }
  }

  async isCurrent(): Promise<boolean> {
    try { return registryRevision(await fs.promises.stat(this.file, { bigint: true })) === this.revision; }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw error;
    }
  }

  async read(id: string): Promise<unknown> {
    const range = this.ranges.get(id);
    // Concurrent selections share an open file, with independent positional reads.
    const opening = this.opening ??= fs.promises.open(this.file, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
    this.readers++;
    try {
      const handle = await opening;
      if (registryRevision(await handle.stat({ bigint: true })) !== this.revision) throw new SessionFailure("read", "changed");
      if (!range) return;
      const bytes = Buffer.alloc(range.length);
      try {
        let offset = 0;
        while (offset < bytes.length) {
          const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, range.offset + offset);
          if (!bytesRead) throw new SessionFailure("read", "changed");
          offset += bytesRead;
        }
        if (!await this.isCurrent()) throw new SessionFailure("read", "changed");
        return JSON.parse(bytes.toString("utf8"));
      } finally { bytes.fill(0); }
    } finally {
      if (--this.readers === 0) {
        this.opening = undefined;
        await opening.then(handle => handle.close(), () => {});
      }
    }
  }
}
