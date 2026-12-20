import { PathSandbox } from "../fs/workspace-path.js";
import { readdir, readFile, stat } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { basename, relative, resolve } from "node:path";
import { GrepDescription } from "./descriptions.js";
import { formatReferences, identifierPattern } from "./references.js";
import { SKIP_DIRS, strArg, intArg, type Tool, type ToolContext, type ToolResult } from "./types.js";
const execFileAsync = promisify(execFile);

const MAX_RESULTS = 500;

export class GrepTool implements Tool {
  readonly name = "Grep";
  readonly description = GrepDescription;
  readonly category = "read" as const;

  schema(): Record<string, unknown> {
    return {
      name: this.name,
      description: this.description,
      input_schema: {
        type: "object",
        properties: {
          pattern: { type: "string", description: "用于搜索文件内容的正则表达式，不区分大小写" },
          path: { type: "string", description: "要搜索的文件或目录，默认为当前工作目录" },
          include: { type: "string", description: "可选的文件名 Glob 过滤条件，例如 *.ts" },
          context: { type: "integer", minimum: 0, maximum: 20, description: "每个匹配前后的上下文行数" },
          output_mode: { type: "string", enum: ["content", "files_with_matches", "count", "references"], default: "content",
            description: "返回命中行、文件路径或匹配行数。references 按区分大小写的单个标识符找声明、调用和导入候选。仅 content 包含上下文。" },
        },
        required: ["pattern"],
      },
    };
  }

  async execute(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
    const pattern = strArg(args, "pattern");
    if (!pattern) return { output: "Error: pattern is required", isError: true };

    const mode = strArg(args, "output_mode", "content");
    const references = mode === "references";
    const identifier = references ? identifierPattern(pattern) : undefined;
    if (references && !identifier) return { output: "references 仅接受一个标识符，正则表达式请使用 content 模式。", isError: true };
    let regex: RegExp;
    try {
      regex = identifier ?? new RegExp(pattern, "i");
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return { output: `Error: invalid regular expression: ${message}`, isError: true };
    }

    let root: string;
    let searchPath: string;
    try {
      const sandbox = ctx.pathSandbox ?? new PathSandbox(ctx.workDir);
      root = sandbox.resolve(".");
      searchPath = sandbox.resolve(strArg(args, "path", "."));
    } catch (error) { return { output: String(error), isError: true }; }
    const include = strArg(args, "include");
    if (ctx.abortSignal?.aborted) return { output: "搜索已取消", isError: true };
    const context = Math.min(20, Math.max(0, intArg(args, "context", 0)));
    const truncation = `\n[仅显示前 ${MAX_RESULTS} 行。请缩小 path 或 include${mode === "content" ? "，或用 output_mode=count 定位文件" : ""}。]`;
    const arguments_ = ["--no-config", "--no-follow", "--path-separator", "/", "--with-filename", "--no-heading", "--color", "never", "--ignore-case", "--no-require-git"];
    if (references) arguments_.push("--fixed-strings", "--case-sensitive", "--line-number", "--max-count", String(MAX_RESULTS + 1));
    else if (mode === "files_with_matches") arguments_.push("--files-with-matches");
    else if (mode === "count") arguments_.push("--count");
    else arguments_.push("--line-number", "--max-count", String(MAX_RESULTS + 1), "--context", String(context));
    if (include) arguments_.push("--glob", include);
    for (const directory of SKIP_DIRS) arguments_.push("--glob", `!**/${directory}/**`);
    arguments_.push("--", pattern, relative(root, searchPath) || ".");
    try {
      const { stdout } = await execFileAsync("rg", arguments_, { cwd: root, encoding: "utf8", maxBuffer: 2 * 1024 * 1024, timeout: 30_000,
        ...(ctx.abortSignal ? { signal: ctx.abortSignal } : {}), windowsHide: true });
      // Let rg normalize only path separators. Backslashes in source are evidence.
      const lines = stdout.replace(/\r?\n$/, "").replace(/^\.\//gm, "").split(/\r?\n/);
      if (identifier) return { output: formatReferences(lines.slice(0, MAX_RESULTS), identifier, lines.length > MAX_RESULTS, ctx.readPageChars ?? 10000), isError: false };
      return { output: lines.slice(0, MAX_RESULTS).join("\n") + (lines.length > MAX_RESULTS ? truncation : ""), isError: false };
    } catch (error) {
      const failure = error as { code?: string | number; stderr?: string; stdout?: string };
      if (failure.code === 1) return { output: "No matches found.", isError: false };
      if (failure.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") {
        return { output: `搜索结果超过 2 MiB。请缩小 path 或 include${mode === "content" ? "，或用 output_mode=files_with_matches 仅列出命中文件" : ""}。`, isError: true };
      }
      if (failure.code !== "ENOENT") return { output: `Error searching files: ${ctx.abortSignal?.aborted ? "搜索已取消" : failure.stderr || String(error)}${failure.stdout ? `\nPartial output:\n${failure.stdout.slice(-8000)}` : ""}`, isError: true };
    }
    // Missing rg: git's own file list preserves .gitignore semantics when available.
    let allowed: Set<string> | undefined;
    try {
      const { stdout } = await execFileAsync("git", ["ls-files", "-co", "--exclude-standard", "-z"], { cwd: root, encoding: "utf8", maxBuffer: 4 * 1024 * 1024, timeout: 10_000, windowsHide: true, ...(ctx.abortSignal ? { signal: ctx.abortSignal } : {}) });
      allowed = new Set(stdout.split("\0").map((name) => resolve(root, name)));
    } catch { /* The fallback below is restricted to ordinary local text files. */ }
    const results: string[] = [];
    let skippedLarge = 0;

    const searchFile = async (filePath: string): Promise<void> => {
      if (ctx.abortSignal?.aborted) throw new Error("搜索已取消");
      if (allowed && !allowed.has(filePath)) return;
      if (results.length >= MAX_RESULTS) return;
      if (include && !matchesFileGlob(basename(filePath), include)) return;
      try {
        if ((await stat(filePath)).size > 2 * 1024 * 1024) { skippedLarge++; return; }
        const lines = (await readFile(filePath, "utf8")).split("\n");
        const relativePath = relative(root, filePath).replaceAll("\\", "/");
        let count = 0;
        for (let index = 0; index < lines.length && results.length < MAX_RESULTS; index += 1) {
          const line = lines[index]?.replace(/\r$/, "") ?? "";
          regex.lastIndex = 0;
          if (!regex.test(line)) continue;
          if (mode === "files_with_matches") { results.push(relativePath); break; }
          if (mode === "count") count++;
          else results.push(`${relativePath}:${index + 1}:${line}`);
        }
        if (count) results.push(`${relativePath}:${count}`);
      } catch (error) {
        throw new Error(`无法完整搜索 ${filePath}: ${error instanceof Error ? error.message : String(error)}`);
      }
    };

    const walk = async (directory: string): Promise<void> => {
      if (ctx.abortSignal?.aborted) throw new Error("搜索已取消");
      if (results.length >= MAX_RESULTS) return;
      let entries;
      try {
        entries = await readdir(directory, { withFileTypes: true });
      } catch {
        throw new Error(`无法读取目录：${directory}`);
      }
      for (const entry of entries) {
        if (results.length >= MAX_RESULTS) return;
        if (SKIP_DIRS.has(entry.name)) continue;
        const fullPath = resolve(directory, entry.name);
        if (entry.isDirectory()) await walk(fullPath);
        else if (entry.isFile()) await searchFile(fullPath);
      }
    };

    try {
      const info = await stat(searchPath);
      if (info.isDirectory()) await walk(searchPath);
      else if (info.isFile()) await searchFile(searchPath);
    } catch (error) {
      const code = error instanceof Error && "code" in error ? error.code : undefined;
      if (code === "ENOENT") return { output: `Error: path not found: ${strArg(args, "path", ".")}`, isError: true };
      const message = error instanceof Error ? error.message : String(error);
      return { output: `Error searching files: ${message}`, isError: true };
    }

    const limitations = `\n[降级搜索：rg 不可用；${allowed ? "使用 git 忽略规则" : "未取得 git 文件清单，未应用 .gitignore"}；仅搜索不超过 2 MiB 的普通文本文件（跳过 ${skippedLarge} 个大文件）；不包含上下文行。]`;
    if (results.length === 0) return { output: "No matches found." + limitations, isError: false };
    if (identifier) return { output: formatReferences(results, identifier, results.length >= MAX_RESULTS, (ctx.readPageChars ?? 10000) - limitations.length) + limitations, isError: false };
    const truncated = results.length >= MAX_RESULTS ? truncation : "";
    return { output: results.join("\n") + truncated + limitations, isError: false };
  }
}

function matchesFileGlob(fileName: string, pattern: string): boolean {
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  const expression = `^${escaped.replaceAll("*", ".*").replaceAll("?", ".")}$`;
  return new RegExp(expression).test(fileName);
}
