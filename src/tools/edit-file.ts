import { PathSandbox } from "../fs/workspace-path.js";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { EditFileDescription } from "./descriptions.js";
import { boolArg, strArg, type Tool, type ToolContext, type ToolResult } from "./types.js";
import { atomicWriteFile } from "../fs/atomic-write.js";
import { changeSummary, preciseReplace } from "./edit-diff.js";
import { assertFileVersion, contentHash, withFileLock } from "../fs/file-access.js";

export class EditFileTool implements Tool {
  readonly name = "EditFile";
  readonly description = EditFileDescription;
  readonly category = "write" as const;

  schema(): Record<string, unknown> {
    return {
      name: this.name,
      description: this.description,
      input_schema: {
        type: "object",
        properties: {
          file_path: { type: "string", description: "要编辑的文件路径" },
          old_string: { type: "string", description: "要替换的精确原文" },
          new_string: { type: "string", description: "替换后的文本" },
          replace_all: { type: "boolean", default: false, description: "是否替换全部匹配" },
        },
        required: ["file_path", "old_string", "new_string"],
      },
    };
  }

  async execute(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
    const filePath = strArg(args, "file_path");
    if (!filePath) return { output: "错误：file_path 是必填项", isError: true };

    const oldString = args["old_string"];
    const newString = args["new_string"];
    if (typeof oldString !== "string" || oldString.length === 0) {
      return { output: "错误：old_string 必须是非空字符串", isError: true };
    }
    if (typeof newString !== "string") {
      return { output: "错误：new_string 必须是字符串", isError: true };
    }
    if (oldString === newString) {
      return { output: "错误：old_string 和 new_string 不能相同", isError: true };
    }

    try {
      const sandbox = ctx.pathSandbox ?? new PathSandbox(ctx.workDir);
      const target = sandbox.resolve(filePath);
      if (ctx.readFiles && !ctx.readFiles.has(target) && !ctx.readFiles.has(resolve(ctx.workDir, filePath))) {
        return { output: `错误：编辑前必须先使用 ReadFile 读取文件：${filePath}`, isError: true };
      }
      return await withFileLock(target, async () => {
      sandbox.resolve(target);
      if (ctx.fileVersions !== undefined) {
        if (!ctx.fileVersions.has(target)) {
          return { output: "错误：编辑前必须先使用 ReadFile 读取文件", isError: true };
        }
        assertFileVersion(target, ctx.fileVersions.get(target)!);
      }
      const content = await readFile(target, "utf8");
      const expected = contentHash(content);
      const replaceAll = boolArg(args, "replace_all");
      const { content: updated, count } = preciseReplace(content, oldString, newString, replaceAll);
      const diff = changeSummary(content, updated);
      if (ctx.abortSignal?.aborted) throw new Error("File operation cancelled");
      sandbox.resolve(target);
      assertFileVersion(target, expected);
      ctx.fileHistory?.trackEdit(target, contentHash(updated));
      atomicWriteFile(target, updated, () => { sandbox.resolve(target); assertFileVersion(target, expected); });
      ctx.fileVersions?.set(target, contentHash(updated));
      ctx.fileHistory?.recordWrite(target);
      return {
        output: replaceAll && count > 1
          ? `文件已编辑：${filePath}（替换 ${count} 处）\n${diff.diff}`
          : `文件已编辑：${filePath}\n${diff.diff}`,
        isError: false,
        metadata: { filePath: target, ...diff, status: "completed" },
      };
      }, ctx.abortSignal);
    } catch (error) {
      const code = error instanceof Error && "code" in error ? error.code : undefined;
      if (code === "ENOENT") return { output: `错误：文件不存在：${filePath}`, isError: true };
      const message = error instanceof Error ? error.message : String(error);
      return { output: `编辑文件失败：${message}`, isError: true };
    }
  }
}
