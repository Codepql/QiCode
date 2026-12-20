import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { Agent } from "../../src/agent/agent.js";
import { TaskDelivery } from "../../src/agent/delivery.js";
import { taskHistory } from "../../src/compact/recovery.js";
import { Conversation } from "../../src/conversation/conversation.js";
import type { ChatRequest, Provider } from "../../src/llm/client.js";
import { PermissionChecker } from "../../src/permissions/checker.js";
import { ReadCache } from "../../src/tools/read-cache.js";
import { ReadFileTool } from "../../src/tools/read-file.js";
import { createToolRegistry } from "../../src/tui/runtime.js";
import { taskChoices } from "../../src/tui/panel-data.js";
import { formatArgs } from "../../src/tui/tool-display.js";
import { formatMetrics } from "../../src/metrics/run-metrics.js";

function fixture() {
  const workDir = mkdtempSync(join(tmpdir(), "qicode-symbol-"));
  const path = join(workDir, "agent.ts");
  const lines = [
    "/*", "function fake() {}", "*/", "export class Agent {",
    "  private async *runLoop() {", "    launch();", "  }", "}",
    "export const launch = () => true;", "export function create() {}", "function create() {}",
  ];
  writeFileSync(path, lines.join("\n"));
  const context = { workDir, readCache: new ReadCache(), fileVersions: new Map<string, string | null>(), readFiles: new Set<string>() };
  const tool = new ReadFileTool();
  const read = (symbol: string, args = {}) => tool.execute({ file_path: "agent.ts", symbol, ...args }, context);
  return { workDir, path, read, context };
}
const plan = [{ step: "定位执行入口", status: "completed" }, { step: "实现并检查", status: "in_progress" }];

describe("phase six source navigation", () => {
  it("indexes declarations lazily without counting a directory of symbols as a source read", async () => {
    const { read, context } = fixture();
    const outline = await read("*");
    expect(outline.output).toContain("runLoop");
    expect(outline.output).toContain("launch");
    expect(outline.output).not.toContain("fake");
    expect(outline.output).not.toContain("launch();");
    expect(outline.metadata?.read).toBeUndefined();
    expect(context.fileVersions.size).toBe(0);
    expect(context.readFiles.size).toBe(0);
    const result = await read("runLoop", { limit: 2 });
    expect(result.output).toContain("5\t  private async *runLoop()");
    expect(result.metadata?.read).toMatchObject({ startLine: 5, endLine: 6 });
    expect(result.metadata?.readSource).toBe("cache");
    expect(context.readFiles.size).toBe(1);
    expect(formatArgs({ file_path: "agent.ts", symbol: "runLoop" })).toContain("runLoop");
  });

  it("reports ambiguity and misses without granting edit access, and replaces stale locations", async () => {
    const { read, path, context } = fixture();
    const ambiguous = await read("create");
    expect(ambiguous.output).toContain("offset=9");
    expect(ambiguous.output).toContain("offset=10");
    expect((await read("unknown")).output).toContain("Grep");
    expect(context.readFiles.size).toBe(0);
    writeFileSync(path, "export function create() {}");
    expect((await read("create")).metadata?.read).toMatchObject({ startLine: 1, endLine: 1 });
  });

  it("paginates outlines and locates declarations in other common source files", async () => {
    const { read, context, workDir } = fixture();
    const start = await read("*", { limit: 1 });
    expect(start.output).toContain("offset=4");
    const next = await read("*", { offset: 4, limit: 1 });
    expect(next.output).toContain("runLoop");
    for (const [file, text] of [["m.py", "async def process(data):"], ["m.go", "func (s *Service) process() {"], ["m.rs", "pub async fn process() {"]] as const) {
      writeFileSync(join(workDir, file), "  \n" + text);
      const output = await new ReadFileTool().execute({ file_path: file, symbol: "process" }, context);
      expect(output.metadata?.read?.startLine).toBe(2);
    }
  });

  it("keeps one transient plan-mode reminder per request and surfaces the latest checklist", async () => {
    const { workDir } = fixture();
    const registry = createToolRegistry();
    const requests: ChatRequest[] = [];
    const conversation = new Conversation(); conversation.addUserMessage("规划执行路径");
    const provider: Provider = {
      config: { name: "offline", model: "test", protocol: "openai", api_key: "unused", base_url: "http://unused", thinking: false },
      async *stream(request) {
        requests.push(request);
        if (requests.length === 1) {
          yield { type: "tool_call_complete", toolName: "UpdatePlan", toolId: "p", arguments: { steps: plan } };
          yield { type: "tool_call_complete", toolName: "ReadFile", toolId: "outline", arguments: { file_path: "agent.ts", symbol: "*" } };
          yield { type: "tool_call_complete", toolName: "ReadFile", toolId: "f", arguments: { file_path: "agent.ts", symbol: "runLoop" } };
        } else yield { type: "text_delta", text: "done" };
        yield { type: "done" };
      },
    };
    const agent = new Agent({ conversation, provider, registry, workDir, checker: new PermissionChecker(workDir, "plan"), systemPrompt: "offline" });
    let rendered = "";
    for await (const event of agent.run()) if (event.type === "tool_result" && event.toolId === "p") {
      expect(event.isError).toBe(false);
      const primary = { id: "1", title: "任务", status: "运行中", action: "执行", detail: "", started: 0, ...event.metadata };
      rendered = taskChoices(primary, [], [], workDir)[0]!.detail ?? "";
    }
    expect(requests).toHaveLength(2);
    expect(agent.metrics.summary().reads).toHaveLength(1);
    expect(formatMetrics(agent.metrics.summary())).toContain("仅查声明索引 1 次");
    expect(formatMetrics(agent.metrics.summary())).toContain("实际读盘 1");
    expect(rendered).toContain("实现并检查");
    expect(rendered).toContain("1/2");
    for (const request of requests) expect(JSON.stringify(request.messages).match(/计划模式(已|仍)/g)).toHaveLength(1);
    expect(JSON.stringify(conversation.getMessages())).not.toContain("计划模式已激活");
    expect(taskHistory(conversation.getMessages(), 600)).toContain("实现并检查");
  });

  it("rejects competing active steps and never counts planning alone as implementation", async () => {
    const { workDir } = fixture();
    const tool = createToolRegistry().get("UpdatePlan")!;
    const invalid = await tool.execute({ steps: [plan[1], plan[1]] }, { workDir });
    expect(invalid.isError).toBe(true);
    const delivery = new TaskDelivery("实现需求", workDir, false);
    delivery.record("UpdatePlan", { steps: plan }, await tool.execute({ steps: plan }, { workDir }));
    expect(delivery.report().successfulTools).toBe(0);
    expect(delivery.report().status).toBe("blocked");
  });
});
