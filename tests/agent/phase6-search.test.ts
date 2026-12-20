import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { Agent } from "../../src/agent/agent.js";
import { Conversation } from "../../src/conversation/conversation.js";
import { forceCompact } from "../../src/compact/compact.js";
import { RecoveryState, taskHistory } from "../../src/compact/recovery.js";
import type { ChatRequest, Provider } from "../../src/llm/client.js";
import { formatMetrics } from "../../src/metrics/run-metrics.js";
import { PermissionChecker } from "../../src/permissions/checker.js";
import { GrepTool } from "../../src/tools/grep.js";
import { GlobTool } from "../../src/tools/glob.js";
import { ToolRegistry } from "../../src/tools/registry.js";

const config = { name: "test", model: "test", protocol: "openai" as const, api_key: "unused", base_url: "http://unused", thinking: false };
function fixture() {
  const workDir = mkdtempSync(join(tmpdir(), "qicode-search-"));
  writeFileSync(join(workDir, "main.ts"), Array.from({ length: 50 }, () => String.raw`findMe("a\b")`).join("\n"));
  writeFileSync(join(workDir, "other.ts"), "unrelated");
  return workDir;
}

describe("targeted search and task continuity", () => {
  it("lists files and matching line counts without leaking source text, preserving exact matches in content mode", async () => {
    const ctx = { workDir: fixture() };
    const grep = new GrepTool();
    const search = (output_mode: string) => grep.execute({ pattern: "findMe", output_mode, include: "*.ts" }, ctx);
    const files = await search("files_with_matches");
    expect(files.output.split("\n")[0]).toBe("main.ts");
    expect(files.output).not.toContain("findMe");
    expect((await search("count")).output.split("\n")[0]).toBe("main.ts:50");
    expect((await search("content")).output).toContain(String.raw`main.ts:1:findMe("a\b")`);
  });

  it("counts all matching lines past the display limit and points broad searches to a narrower mode", async () => {
    const workDir = fixture();
    writeFileSync(join(workDir, "many.ts"), "findMe\n".repeat(600));
    const grep = new GrepTool();
    const args = { pattern: "findMe", path: "many.ts" };
    const count = await grep.execute({ ...args, output_mode: "count" }, { workDir });
    expect(count.output.split("\n")[0]).toBe("many.ts:600");
    expect((await grep.execute(args, { workDir })).output).toContain("output_mode=count");
  });

  it("rechecks on each round and only nudges after consecutive unchanged results", async () => {
    const workDir = fixture();
    const registry = new ToolRegistry(); registry.register(new GlobTool());
    const conversation = new Conversation(); conversation.addUserMessage("定位源码");
    let turn = 0;
    const nudges: number[] = [];
    const provider: Provider = { config, async *stream(request) {
      turn++;
      if (JSON.stringify(request.messages).includes("查询没有新增证据")) nudges.push(turn);
      if (turn === 3) writeFileSync(join(workDir, "added.ts"), "");
      if (turn <= 5) yield { type: "tool_call_complete", toolName: "Glob", toolId: "g" + turn, arguments: { pattern: "*.ts" } };
      yield { type: "done" };
    } };
    const agent = new Agent({ provider, conversation, registry, checker: new PermissionChecker(workDir), workDir, systemPrompt: "offline" });
    for await (const _ of agent.run()) { /* offline */ }
    expect(nudges).toEqual([6]);
  });

  it.each(["Grep", "Glob"])("shares identical %s queries per batch, preserving per-call IDs, changes and new results", async (name) => {
    const workDir = fixture();
    const tool = name === "Grep" ? new GrepTool() : new GlobTool();
    const execute = vi.spyOn(tool, "execute");
    const registry = new ToolRegistry(); registry.register(tool);
    const conversation = new Conversation(); conversation.addUserMessage("定位源码");
    const requests: ChatRequest[] = [];
    const pattern = name === "Grep" ? "findMe" : "*.ts";
    const call = (toolId: string, args: object) => ({ type: "tool_call_complete" as const, toolName: name, toolId, arguments: { ...args } });
    const provider: Provider = { config, async *stream(request) {
      requests.push(request);
      if (requests.length === 1) {
        yield call("one", { path: ".", pattern });
        yield call("two", { pattern, path: "." });
        yield call("different", { pattern: name === "Grep" ? "unrelated" : "other.ts" });
      } else if (requests.length === 2) {
        writeFileSync(join(workDir, "new.ts"), "findMe");
        yield call("again", { path: ".", pattern });
      }
      yield { type: "done" };
    } };
    const agent = new Agent({ provider, conversation, registry, checker: new PermissionChecker(workDir), workDir, systemPrompt: "offline" });
    for await (const _ of agent.run()) { /* offline */ }
    expect(execute).toHaveBeenCalledTimes(3);
    const results = conversation.getMessages().flatMap((m) => m.content).filter((b) => b.type === "tool_result");
    expect(results.map((result) => result.toolUseId)).toEqual(["one", "two", "different", "again"]);
    expect(results[0]!.content).toEqual(results[1]!.content);
    expect(results[3]!.content).toContain("new.ts");
    expect(formatMetrics(agent.metrics.summary())).toContain("搜索 4 次 · 同批共享 1 次");
    if (name === "Grep") {
      const sent = requests.at(-1)!.messages.flatMap((m) => m.content).filter((b) => b.type === "tool_result");
      expect(sent[0]!.content).toContain("two");
      expect(sent[1]!.content).toContain("main.ts:1:");
      expect(sent[3]!.content).toContain("new.ts");
    }
  });

  it("records unexecuted and uncertain actions without exposing commands or unseen code", () => {
    const conversation = new Conversation();
    conversation.addAssistantMessage([
      { type: "tool_use", id: "one", name: "WriteFile", input: { file_path: "skip.ts", content: "unseen code" } },
      { type: "tool_use", id: "two", name: "Bash", input: { command: "local-check --secret argument", purpose: "verification" } },
      { type: "tool_use", id: "three", name: "ReadFile", input: { file_path: "main.ts" } },
    ]);
    conversation.addToolResultsMessage([
      { type: "tool_result", toolUseId: "one", content: "blocked", isError: true, executionState: "not_executed" },
      { type: "tool_result", toolUseId: "two", content: "error", isError: true, executionState: "unknown" },
      { type: "tool_result", toolUseId: "three", content: "body", isError: false, evidence: { version: "v1", path: "main.ts", startLine: 2, endLine: 9, totalLines: 100 } },
    ]);
    const text = taskHistory(conversation.getMessages(), 400);
    expect(text).toContain("未执行");
    expect(text).toContain("结果未知");
    expect(text).toContain("第 2-9 行");
    expect(text).not.toMatch(/unseen|secret|body/);
  });

  it("preserves recent edit and verification facts in the saved summary when a model omits them", async () => {
    const conversation = new Conversation();
    conversation.addUserMessage("修复问题并验证");
    const run = (id: string, name: string, input: Record<string, unknown>, exitCode?: number) => {
      conversation.addAssistantMessage([{ type: "tool_use", id, name, input }]);
      conversation.addToolResultsMessage([{ type: "tool_result", toolUseId: id, content: "long result ".repeat(300),
        isError: !!exitCode, ...(exitCode === undefined ? {} : { display: { exitCode } }) }]);
    };
    run("test", "Bash", { command: "npm test", purpose: "verification" }, 0);
    run("edit", "EditFile", { file_path: "src/new.ts", new_string: "private body" });
    run("fail", "Bash", { command: "npm run build", purpose: "verification" }, 1);
    for (let i = 0; i < 5; i++) conversation.addUserMessage("tail-" + i);
    const provider: Provider = { config, async *stream() {
      yield { type: "text_delta", text: "short summary" }; yield { type: "done" };
    } };
    const result = await forceCompact(conversation, provider, new RecoveryState(), []);
    expect(result.compacted).toBe(true);
    const summary = result.boundary!.summary;
    expect(summary).toContain("src/new.ts");
    expect(summary).toContain("build");
    expect(summary).toContain("退出码 1");
    expect(summary).not.toContain("private body");
    expect(summary).not.toContain("验证通过");
  });
});
