import { mkdtempSync, renameSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { Agent } from "../../src/agent/agent.js";
import { Conversation } from "../../src/conversation/conversation.js";
import type { ConversationMessage } from "../../src/conversation/types.js";
import { ContextTooLongError, type ChatRequest, type Provider } from "../../src/llm/client.js";
import { formatMetrics } from "../../src/metrics/run-metrics.js";
import { PermissionChecker } from "../../src/permissions/checker.js";
import { ReadFileTool } from "../../src/tools/read-file.js";
import { ToolRegistry } from "../../src/tools/registry.js";
import { estimateMessages, forceCompact } from "../../src/compact/compact.js";
import { RecoveryState } from "../../src/compact/recovery.js";
import { projectToolHistory } from "../../src/toolresult/history.js";

const config = { name: "test", model: "test", protocol: "openai" as const, api_key: "unused", base_url: "http://unused", thinking: false };
const source = Array.from({ length: 120 }, (_, index) => `line-${index} ${"x".repeat(21)}`).join("\n");
const read = (id: string, args = {}) => ({
  type: "tool_call_complete" as const, toolId: id, toolName: "ReadFile", arguments: { file_path: "sample.ts", ...args },
});
const results = (messages: readonly ConversationMessage[]) => messages.flatMap((message) => message.content).filter((block) => block.type === "tool_result");
function fixture() {
  const workDir = mkdtempSync(join(tmpdir(), "qicode-phase6-"));
  const path = join(workDir, "sample.ts");
  writeFileSync(path, source);
  const registry = new ToolRegistry(); registry.register(new ReadFileTool());
  const conversation = new Conversation(); conversation.addUserMessage("检查文件内容，不修改文件");
  return { path, workDir, registry, conversation, checker: new PermissionChecker(workDir), systemPrompt: "offline" };
}

describe("phase six execution", () => {
  it("shares physical reads, keeps every outcome and sends a single complete copy", async () => {
    const ctx = fixture();
    const requests: ChatRequest[] = [];
    const provider: Provider = { config, async *stream(request) {
      requests.push(request);
      if (requests.length === 1) { yield read("a"); yield read("b", { file_path: "./sample.ts", limit: 30 }); }
      else if (requests.length <= 5) yield read("r" + requests.length);
      else yield { type: "text_delta", text: "answer" };
      yield { type: "done" };
    } };
    const agent = new Agent({ ...ctx, provider, contextWindow: 6000, maxOutput: 1000 });
    for await (const _ of agent.run()) { /* offline */ }
    expect(requests).toHaveLength(6);
    expect(requests.every((request) => request.systemPrompt === "offline")).toBe(true);
    const sent = results(requests.at(-1)!.messages);
    expect(sent.map((block) => block.toolUseId)).toEqual(["a","b","r2","r3","r4","r5"]);
    expect(sent.filter((block) => block.content.includes("line-0 "))).toHaveLength(1);
    expect(sent.at(-1)?.content).toContain("line-119 ");
    const history = ctx.conversation.getMessages();
    const original = results(history);
    expect(original.every((block) => block.content.includes("line-0 "))).toBe(true);
    const size = (blocks: typeof original) => blocks.reduce((sum, block) => sum + block.content.length, 0);
    expect(size(sent)).toBeLessThan(size(original) / 4);
    expect(history.filter((message) => Conversation.visibleText(message).includes("连续两轮"))).toHaveLength(1);
    history.forEach((message, index) => {
      const calls = message.content.filter((block) => block.type === "tool_use");
      if (calls.length) expect(results([history[index + 1]!]).map((block) => block.toolUseId)).toEqual(calls.map((call) => call.id));
    });
    expect(agent.metrics.summary().reads.map((entry) => entry.source)).toEqual(["disk","shared","cache","cache","cache","cache"]);
    expect(formatMetrics(agent.metrics.summary())).toContain("实际读盘 1");
    expect(agent.metrics.summary().compactions.attempts).toBe(0);
  });

  it("drops cached content after user steering", async () => {
    const ctx = fixture();
    let turn = 0;
    let pending = false;
    const provider: Provider = { config, async *stream() {
      if (++turn <= 2) yield read("check-" + turn);
      pending = turn === 1;
      yield { type: "done" };
    } };
    const agent = new Agent({ ...ctx, provider, takeSteering() {
      if (!pending) return [];
      pending = false;
      return ["重新核对磁盘上的文件"];
    } });
    for await (const _ of agent.run()) { /* offline */ }
    expect(agent.metrics.summary().reads.map((entry) => entry.source)).toEqual(["disk", "disk"]);
  });

  it("refreshes same-size replacements and honors forced reads and new ranges", async () => {
    const ctx = fixture(); let turn = 0;
    const provider: Provider = { config, async *stream() {
      turn++;
      if (turn === 1) yield read("first", { limit: 3 });
      if (turn === 2) yield read("next", { offset: 3, limit: 2 });
      if (turn === 3) {
        writeFileSync(ctx.path + ".tmp", source.replace("line-0 ", "edited "));
        renameSync(ctx.path + ".tmp", ctx.path);
        yield read("changed", { limit: 3 });
      }
      if (turn === 4) yield read("force", { fresh: true, limit: 3 });
      yield { type: "done" };
    } };
    const agent = new Agent({ ...ctx, provider });
    for await (const _ of agent.run()) { /* offline */ }
    const output = results(ctx.conversation.getMessages());
    expect(output[1]?.content).toContain("4\tline-3");
    expect(output[2]?.content).toContain("1\tedited");
    expect(agent.metrics.summary().reads.map((entry) => entry.source)).toEqual(["disk", "cache", "disk", "disk"]);
    expect(agent.metrics.summary().reads[2]?.kind).toBe("changed");
  });

  it("uses a complete next line for automatic paging and respects an explicit limit", async () => {
    const ctx = fixture();
    writeFileSync(ctx.path, source + "\n" + source);
    const requests: ChatRequest[] = [];
    let next = 0;
    const provider: Provider = { config, async *stream(request) {
      requests.push(request);
      if (requests.length === 1) yield read("page");
      if (requests.length === 2) {
        next = results(request.messages)[0]!.evidence!.endLine;
        yield read("next", { offset: next, limit: 2 });
      }
      yield { type: "done" };
    } };
    const agent = new Agent({ ...ctx, provider, contextWindow: 6000, maxOutput: 1000 });
    for await (const _ of agent.run()) { /* offline */ }
    const [page, tail] = results(requests.at(-1)!.messages);
    expect(next).toBeGreaterThan(0);
    expect(page!.content).toContain(`offset=${next}`);
    expect(page!.content).not.toContain("persisted-output");
    expect(page!.content.length).toBeLessThanOrEqual(4000);
    expect(tail!.content.startsWith(`${next + 1}\tline-${next % 120} `)).toBe(true);
    expect(tail!.evidence?.endLine).toBe(next + 2);
    expect(agent.metrics.summary().reads.map((entry) => entry.source)).toEqual(["disk", "cache"]);
  });

  it("keeps unique ranges, changed versions, errors and unknown outcomes", () => {
    const entry = (id: string, version: string, endLine: number) => ({
      type: "tool_result" as const, toolUseId: id, content: "1\t" + "x".repeat(1800), isError: false,
      evidence: { path: "sample.ts", startLine: 1, endLine, totalLines: 10, version },
    });
    const messages = [{ role: "user" as const, content: [
      entry("old", "v1", 10), entry("full", "v2", 10), entry("page", "v2", 4),
      { ...entry("failed", "v2", 10), isError: true },
      { ...entry("unknown", "v2", 10), executionState: "unknown" as const },
      { ...entry("spill", "v2", 10), content: "<persisted-output>preview</persisted-output>" },
    ] }];
    expect(projectToolHistory(messages, 20000)).toEqual(messages);
    const shortened = results(projectToolHistory(messages, 0, true));
    expect(shortened[0]!.content).toContain("已缩短");
    expect(shortened.slice(3)).toEqual(messages[0]!.content.slice(3));
  });

  it("preserves history when the summary stream is cut short", async () => {
    const ctx = fixture();
    for (let n = 0; n < 8; n++) ctx.conversation.addUserMessage("task ".repeat(300));
    const original = ctx.conversation.getMessages();
    const provider: Provider = { config, async *stream() {
      yield { type: "text_delta", text: "incomplete" };
      yield { type: "done", stopReason: "length" };
    } };
    await expect(forceCompact(ctx.conversation, provider, new RecoveryState(), [])).rejects.toThrow("摘要未完整返回");
    expect(ctx.conversation.getMessages()).toEqual(original);
  });

  it("avoids an unhelpful summary when the latest instruction alone cannot fit", async () => {
    const ctx = fixture();
    for (let i = 0; i < 6; i++) ctx.conversation.addUserMessage("old text");
    ctx.conversation.addUserMessage("huge ".repeat(8000));
    const original = ctx.conversation.getMessages();
    let calls = 0;
    const provider: Provider = { config, async *stream() { calls++; yield { type: "done" }; } };
    const agent = new Agent({ ...ctx, provider, contextWindow: 6000, maxOutput: 1000 });
    let reason;
    for await (const event of agent.run()) if (event.type === "loop_complete") reason = event.stopReason;
    expect(reason).toBe("context_too_long");
    expect(calls).toBe(0);
    expect(ctx.conversation.getMessages()).toEqual(original);
  });

  it("recovers a rejected short text conversation while keeping the current user turn", async () => {
    const ctx = fixture();
    ctx.conversation.addAssistantMessage([{ type: "text", text: "old ".repeat(500) }]);
    ctx.conversation.addUserMessage("current task");
    const requests: ChatRequest[] = [];
    const provider: Provider = { config, async *stream(request) {
      requests.push(request);
      if (requests.length === 1) throw new ContextTooLongError();
      yield { type: "text_delta", text: "compact answer" };
      yield { type: "done" };
    } };
    for await (const _ of new Agent({ ...ctx, provider }).run()) { /* offline */ }
    expect(requests.map((request) => request.systemPrompt.includes("summarize"))).toEqual([false, true, false]);
    expect(JSON.stringify(requests[2])).toContain("current task");
    expect(estimateMessages(requests[2]!.messages)).toBeLessThan(estimateMessages(requests[0]!.messages));
  });

  it("bounds the summary request itself and never serializes hidden thinking into it", async () => {
    const ctx = fixture();
    ctx.conversation.addAssistantMessage([{ type: "thinking", thinking: "private trace", signature: "sig", hidden: true }, { type: "text", text: "old history ".repeat(6000) }]);
    for (let i = 0; i < 6; i++) ctx.conversation.addUserMessage("message " + i);
    const requests: ChatRequest[] = [];
    const provider: Provider = { config, async *stream(request) {
      requests.push(request);
      yield { type: "text_delta", text: "short summary" }; yield { type: "done" };
    } };
    const agent = new Agent({ ...ctx, provider, contextWindow: 6000, maxOutput: 1000 });
    for await (const _ of agent.run()) { /* offline */ }
    expect(requests).toHaveLength(2);
    expect(requests[0]!.systemPrompt).toContain("summarize");
    expect(estimateMessages(requests[0]!.messages) + requests[0]!.maxOutputTokens!).toBeLessThan(6000);
    expect(JSON.stringify(requests[0])).not.toContain("private trace");
    expect(JSON.stringify(requests[0])).toContain("检查文件内容");
    expect(JSON.stringify(requests[1])).toContain("message 5");
  });

  it("shrinks a rejected short tool history once without replaying the tool or losing reminders", async () => {
    const ctx = fixture(); const requests: ChatRequest[] = [];
    let drained = 0;
    const provider: Provider = { config, async *stream(request) {
      requests.push(request);
      if (requests.length === 1) yield read("a");
      else if (requests.length === 2) throw new ContextTooLongError();
      else yield { type: "text_delta", text: "recovered" };
      yield { type: "done" };
    } };
    const agent = new Agent({ ...ctx, provider, transientReminders: () => [`notification-${++drained}`] });
    for await (const _ of agent.run()) { /* offline */ }
    expect(requests).toHaveLength(3);
    expect(JSON.stringify(requests[2])).toContain("notification-2");
    expect(results(requests[2]!.messages)[0]?.content.length).toBeLessThan(1200);
    expect(results(ctx.conversation.getMessages())[0]?.content).toContain("line-119");
    expect(agent.metrics.summary().tools).toBe(1);
  });
});
