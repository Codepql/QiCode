import { PathSandbox } from "../fs/workspace-path.js";
import { ReadCache } from "./read-cache.js";
import { locateDeclaration } from "./source-index.js";
import { intArg, strArg, type Tool, type ToolContext, type ToolResult } from "./types.js";
import { ReadFileDescription } from "./descriptions.js";

export class ReadFileTool implements Tool {
  readonly name = "ReadFile";
  readonly description = ReadFileDescription;
  readonly category = "read" as const;

  schema(): Record<string, unknown> {
    return {
      name: this.name,
      description: this.description,
      input_schema: {
        type: "object",
        properties: {
          file_path: { type: "string", description: "要读取的文件路径" },
          symbol: { type: "string", minLength: 1, maxLength: 160, description: "JS/TS、Python、Go、Rust 声明名。* 只列索引，唯一命中从声明行起读，默认 60 行。" },
          offset: { type: "integer", default: 0, description: "从第几行开始读取，使用从 0 开始的偏移量" },
          limit: { type: "integer", description: "最多读取的行数，省略时自动分页，每页最多 2000 行" },
          fresh: { type: "boolean", description: "用户明确要求重新核对磁盘内容时设为 true，跳过缓存" },
        },
        required: ["file_path"],
      },
    };
  }

  async execute(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
    const filePath = strArg(args, "file_path");
    if (!filePath) return { output: "Error: file_path is required", isError: true };

    const symbol = strArg(args, "symbol").trim();
    let offset = Math.max(0, intArg(args, "offset", 0));
    const limit = Math.max(0, intArg(args, "limit", symbol ? 60 : 2000));
    try {
      const absolutePath = (ctx.pathSandbox ?? new PathSandbox(ctx.workDir)).resolve(filePath);
      if (ctx.abortSignal?.aborted) return { output: "读取已取消", isError: true };
      const { snapshot, source } = await (ctx.readCache ?? new ReadCache()).read(absolutePath, args.fresh === true, ctx.abortSignal);
      if (ctx.abortSignal?.aborted) return { output: "读取已取消", isError: true };
      const { version, lines: allLines } = snapshot;
      if (args.symbol !== undefined) {
        if (!symbol) return { isError: true, output: "symbol 不能为空。请提供声明名或 *。" };
        const location = locateDeclaration(absolutePath, allLines, symbol, offset, limit, ctx.readPageChars ?? 12000);
        if ("notice" in location) return {
          output: location.notice, isError: false, metadata: { filePath: absolutePath, readSource: source, lookupOnly: true },
        };
        offset = location.offset;
      }
      const page = args.limit === undefined ? ctx.readPageChars : undefined;
      const lines: string[] = [];
      let chars = 0;
      for (let i = offset; i < Math.min(allLines.length, offset + limit); i++) {
        const line = `${i + 1}\t${allLines[i]!.replace(/\r$/, "")}`;
        if (page && lines.length && chars + line.length > page) break;
        lines.push(line);
        chars += line.length + 1;
      }
      // Leave space for a continuation hint only on partial pages, always making progress.
      if (page && (offset > 0 || lines.length < allLines.length)) {
        while (lines.length > 1 && chars + 80 > page) chars -= lines.pop()!.length + 1;
      }
      const end = Math.min(allLines.length, offset + lines.length);
      const range = offset > 0 || end < allLines.length ? `\n[已显示 ${lines.length ? offset + 1 : 0}-${end}/${allLines.length} 行${end < allLines.length ? `；继续读取请用 offset=${end}` : "；已到文件末尾"}]` : "";
      if (lines.length) {
        ctx.fileVersions?.set(absolutePath, version);
        ctx.readFiles?.add(absolutePath);
      }
      return {
        output: lines.join("\n") + range,
        isError: false,
        metadata: { filePath: absolutePath, readSource: source, read: { version, startLine: lines.length ? offset + 1 : 0, endLine: lines.length ? end : 0, totalLines: allLines.length } },
      };
    } catch (error) {
      const code = error instanceof Error && "code" in error ? error.code : undefined;
      if (code === "EISDIR") return { output: "Target is a directory. Use Glob to find files inside it.", isError: true };
      if (code === "ENOENT") {
        return { output: `Error: file not found: ${filePath}`, isError: true };
      }
      const message = error instanceof Error ? error.message : String(error);
      return { output: `Error reading file: ${message}`, isError: true };
    }
  }
}
