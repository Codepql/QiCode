import { open } from "node:fs/promises";
import type { BigIntStats } from "node:fs";
import { contentHash } from "../fs/file-access.js";

export type ReadSource = "disk" | "cache" | "shared";
interface Snapshot { version: string; lines: string[] }
interface Entry { stamp: string; snapshot: Snapshot; cost: number }
interface Observation { snapshot: Snapshot; source: ReadSource }

const CACHE_BYTES = 8 * 1024 * 1024;
const MAX_FILES = 16;

function stamp(info: BigIntStats): string {
  return [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join(":");
}

/** One task, one canonical path per in-flight read. Permission checks precede this cache. */
export class ReadCache {
  readonly #pending = new Map<string, Promise<Observation>>();
  readonly #recent = new Map<string, Entry>();
  #bytes = 0;

  clear(): void {
    this.#recent.clear();
    this.#bytes = 0;
  }

  async read(path: string, fresh: boolean, signal?: AbortSignal): Promise<Observation> {
    const pending = this.#pending.get(path);
    if (pending && !fresh) return { snapshot: (await pending).snapshot, source: "shared" };
    const loading = this.load(path, fresh, signal);
    this.#pending.set(path, loading);
    try { return await loading; }
    finally { if (this.#pending.get(path) === loading) this.#pending.delete(path); }
  }

  private forget(path: string): void {
    const previous = this.#recent.get(path);
    if (previous) this.#bytes -= previous.cost;
    this.#recent.delete(path);
  }

  private async load(path: string, fresh: boolean, signal?: AbortSignal): Promise<Observation> {
    // Opening the target also checks current read access. Stat the same handle we read.
    const file = await open(path, "r");
    try {
      const info = await file.stat({ bigint: true });
      if (info.isDirectory()) throw new Error("Target is a directory. Use Glob to find files inside it.");
      if (info.size > 16n * 1024n * 1024n) throw new Error("文件超过 16 MiB 读取上限，请先使用 Grep 定位或缩小输入文件。");
      signal?.throwIfAborted();
      const key = stamp(info);
      const cached = this.#recent.get(path);
      this.forget(path);
      if (!fresh && cached?.stamp === key) {
        this.#recent.set(path, cached);
        this.#bytes += cached.cost;
        return { snapshot: cached.snapshot, source: "cache" };
      }
      const content = await file.readFile({ encoding: "utf8", signal });
      const snapshot = { version: contentHash(content), lines: content.split("\n") };
      const cost = 2 * content.length + 48 * snapshot.lines.length;
      // Do not keep unstable reads, files without identity, or very large split arrays.
      if (info.isFile() && info.ino !== 0n && cost <= CACHE_BYTES && key === stamp(await file.stat({ bigint: true }))) {
        this.forget(path);
        while (this.#recent.size >= MAX_FILES || this.#bytes + cost > CACHE_BYTES) {
          this.forget(this.#recent.keys().next().value!);
        }
        this.#recent.set(path, { stamp: key, snapshot, cost });
        this.#bytes += cost;
      }
      return { snapshot, source: "disk" };
    } finally { await file.close(); }
  }
}
