import { realpathSync } from "node:fs";
import { isAbsolute, parse, relative, resolve, sep } from "node:path";
import { canonicalFilePath } from "./file-access.js";

export function isWithinRoot(root: string, target: string): boolean {
  const rel = relative(root, target);
  return rel !== ".." && !rel.startsWith(".." + sep) && !isAbsolute(rel);
}

function validatePath(path: string): void {
  if (!path.trim() || path.includes("\0")) throw new Error("文件路径为空或无效");
  if (process.platform !== "win32") return;
  // Drive-relative paths, device namespaces and alternate streams are not normal files.
  const components = path.replace(/^[a-z]:/i, "").split(/[\\/]/);
  const reserved = /^(?:con|prn|aux|nul|conin\$|conout\$|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i;
  const ambiguous = components.some((part) => part !== "." && part !== ".."
    && (/[. ]$|:/.test(part) || reserved.test(part)));
  if (/^[a-z]:(?![\\/])|^[\\/]{2}[?.][\\/]/i.test(path) || ambiguous) {
    throw new Error("不支持该 Windows 路径，请使用项目相对路径");
  }
}

/** Pin allowed roots and resolve existing ancestors even for files not yet created. */
export class PathSandbox {
  readonly #roots: string[] = [];
  constructor(private readonly projectDir: string) {
    this.addRoot(projectDir);
  }

  addRoot(root: string): void {
    this.#roots.push(realpathSync.native(resolve(root)));
  }

  resolve(filePath: string): string {
    validatePath(filePath);
    const absolute = resolve(this.projectDir, filePath);
    // Never contact an unrelated network share to decide whether it is trusted.
    if (process.platform === "win32" && absolute.startsWith("\\\\")
      && !this.#roots.some((root) => parse(root).root.toLowerCase() === parse(absolute).root.toLowerCase())) {
      throw new Error("不允许访问工作区外的网络共享");
    }
    const target = canonicalFilePath(absolute);
    if (!this.#roots.some((root) => isWithinRoot(root, target))) {
      throw new Error("路径超出工作区，请使用项目内的文件或目录");
    }
    return target;
  }

  check(filePath: string): { effect: "deny"; reason: string } | null {
    try { this.resolve(filePath); return null; }
    catch (error) {
      return { effect: "deny", reason: error instanceof Error ? error.message : "无法确认路径安全" };
    }
  }
}
