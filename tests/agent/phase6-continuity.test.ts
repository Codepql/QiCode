import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { Agent } from "../../src/agent/agent.js";
import { continuationLimits, explicitReadOnly, verificationProhibited } from "../../src/agent/task-intent.js";
import { Conversation } from "../../src/conversation/conversation.js";
import type { Provider } from "../../src/llm/client.js";
import { PermissionChecker } from "../../src/permissions/checker.js";
import { inspectSession } from "../../src/session/catalog.js";
import { runSession } from "../../src/session/run-session.js";
import { loadSession, rebuildFromSession, saveMessage, type SessionMessage } from "../../src/session/session.js";
import { GrepTool } from "../../src/tools/grep.js";
import { createToolRegistry } from "../../src/tui/runtime.js";

const config = { name: "offline", model: "test", protocol: "openai" as const, api_key: "unused", base_url: "http://unused", thinking: false };
const entry = (type: string, data: unknown): SessionMessage => ({ type, role: "system", timestamp: "2026-10-02T00:00:00Z", content: JSON.stringify(data) });
function fixture() {
  const workDir = mkdtempSync(join(tmpdir(), "qicode-continuity-"));
  writeFileSync(join(workDir, "source.ts"), "export function fetchRecord() { return 1; }\n");
  writeFileSync(join(workDir, "caller.ts"), "import { fetchRecord } from './source';\nconst value = fetchRecord();\nconst fetchRecordLater = 1;\n// fetchRecord()\n");
  const conversation = new Conversation(); conversation.addUserMessage("只读追踪调用关系");
  return { workDir, conversation, systemPrompt: "offline", registry: createToolRegistry(), checker: new PermissionChecker(workDir) };
}

describe("phase six continuity", () => {
  it("carries only explicit restrictions, never previous grants or task text", () => {
    const limits = continuationLimits("只读分析，允许执行测试，不要运行构建和类型检查");
    expect(explicitReadOnly(limits)).toBe(true);
    expect(verificationProhibited(limits, "build")).toBe(true);
    expect(verificationProhibited(limits, "typecheck")).toBe(true);
    expect(verificationProhibited(limits, "test")).toBe(false);
    expect(limits).not.toContain("允许");
    expect(continuationLimits(limits)).toBe(limits);
  });

  it("separates definition, call and import candidates and respects scope with or without rg", async () => {
    const { workDir } = fixture();
    writeFileSync(join(workDir, "multiline.ts"), "  fetchRecord(\n    args,\n  );");
    const grep = new GrepTool();
    const args = { pattern: "fetchRecord", output_mode: "references" };
    for (const fallback of [false, true]) {
      if (fallback) vi.stubEnv("PATH", "");
      try {
        const result = await grep.execute(args, { workDir });
        expect(result.isError).toBe(false);
        expect(result.output).toContain("声明 source.ts:1");
        expect(result.output).toContain("调用 caller.ts:2");
        expect(result.output).toContain("调用 multiline.ts:1");
        expect(result.output).not.toContain("声明 multiline.ts:1");
        expect(result.output).toContain("导入 caller.ts:1");
        expect(result.output).not.toContain("caller.ts:3");
        expect(result.output).not.toContain("caller.ts:4");
        expect(result.output.indexOf("声明 ")).toBeLessThan(result.output.indexOf("调用 "));
        expect((await grep.execute({ ...args, include: "caller.ts" }, { workDir })).output).not.toContain("source.ts:1");
        expect((await grep.execute({ ...args, pattern: "fetch.*" }, { workDir })).isError).toBe(true);
      } finally { vi.unstubAllEnvs(); }
    }
  });

  it("recognizes alternating queries without preventing real scans or flagging new evidence", async () => {
    const ctx = fixture();
    let turn = 0;
    const provider: Provider = { config, async *stream() {
      turn++;
      if (turn <= 6) yield { type: "tool_call_complete", toolId: "q" + turn, toolName: "Glob",
        arguments: { pattern: turn % 2 ? "source*.ts" : "caller*.ts" } };
      yield { type: "done" };
    } };
    for await (const _ of new Agent({ ...ctx, provider }).run()) { /* scripted */ }
    const messages = ctx.conversation.getMessages();
    expect(messages.filter((m) => Conversation.visibleText(m).includes("查询没有新增证据"))).toHaveLength(1);
    expect(messages.flatMap((m) => m.content).filter((b) => b.type === "tool_result")).toHaveLength(6);
  });

  it("resumes the last recorded checklist after compaction and drops it when a new run starts", () => {
    const { workDir, conversation } = fixture();
    const plan = [{ step: "核对入口", status: "completed" }, { step: "核对调用点", status: "in_progress" }];
    const write = (type: string, value: unknown) => saveMessage(workDir, "history", entry(type, value));
    write("run_start_v2", { version: 2, limits: "只读分析" });
    write("task_limits_v2", { limits: "禁止运行构建" });
    write("messages_v2", { version: 2, start: 0, messages: conversation.getMessages() });
    write("tool_outcome_v2", { id: "p", name: "UpdatePlan", result: { isError: false, output: "ok", metadata: { plan } } });
    write("tool_outcome_v2", { id: "bad", name: "UpdatePlan", result: { isError: true, output: "failed", metadata: { plan: [plan[0]] } } });
    write("compact_boundary", { summary: "prior", keep: [] });
    const previous = inspectSession(workDir, "history").progress;
    expect(previous?.plan).toEqual(plan);
    expect(explicitReadOnly(previous!.limits)).toBe(true);
    expect(verificationProhibited(previous!.limits, "build")).toBe(true);
    write("delivery_v2", { status: "completed", message: "previous delivery" });
    write("run_end_v2", { stopReason: "completed" });
    write("run_start_v2", { version: 2 });
    write("messages_v2", { version: 2, start: 0, messages: conversation.getMessages() });
    const restored = inspectSession(workDir, "history");
    expect(restored.progress).toBeUndefined();
    expect(JSON.stringify(restored.messages)).not.toContain("previous delivery");
  });

  it("only clones appended messages when journaling a parallel batch and can replay all results", async () => {
    const ctx = fixture();
    let turns = 0;
    const provider: Provider = { config, async *stream() {
      if (turns++ === 0) for (let i = 0; i < 10; i++) yield { type: "tool_call_complete", toolId: "r" + i, toolName: "ReadFile", arguments: { file_path: "source.ts" } };
      else yield { type: "text_delta", text: "已定位" };
      yield { type: "done" };
    } };
    const snapshots = vi.spyOn(ctx.conversation, "getMessages");
    for await (const _ of runSession({ ...ctx, provider, sessionId: "batch" })) { /* scripted */ }
    expect(snapshots.mock.calls.filter((args) => !args[0]).length).toBeLessThan(9);
    const restored = rebuildFromSession(loadSession(ctx.workDir, "batch"));
    expect(restored.flatMap((m) => m.content).filter((b) => b.type === "tool_result")).toHaveLength(10);
    expect(Conversation.visibleText(restored.at(-1)!)).toBe("已定位");
  });
});
