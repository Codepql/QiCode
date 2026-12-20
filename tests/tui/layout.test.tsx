import React from "react";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { render } from "ink-testing-library";
import { describe, expect, it, vi } from "vitest";
import type { ConversationMessage } from "../../src/conversation/types.js";
import { Conversation } from "../../src/conversation/conversation.js";
import { ChatView } from "../../src/tui/chat-view.js";
import { Activity, activityLabel } from "../../src/tui/activity.js";
import { Header } from "../../src/tui/header.js";
import { InputBox } from "../../src/tui/input-box.js";
import { PermissionDialog } from "../../src/tui/permission-dialog.js";
import { sanitizeTerminalText } from "../../src/tui/sanitize-terminal.js";
import { StatusBar } from "../../src/tui/status-bar.js";
import { createDefaultRegistry } from "../../src/commands/commands.js";

describe("TUI layout", () => {
  it("renders the fixed cat header and metadata on wide terminals", () => {
    const view = render(<Header version="0.1.0" model="claude" workDir="E:\\work" columns={80} rows={24} />);
    expect(view.lastFrame()).toContain(" /\\_/\\");
    expect(view.lastFrame()).toContain("( o.o )");
    expect(view.lastFrame()).toContain(" > ^ <");
    expect(view.lastFrame()).toContain("QiCode v0.1.0");
    expect(view.lastFrame()).toContain("claude");
    expect(view.lastFrame()).not.toContain("anthropic");
  });

  it("hides the cat on narrow terminals", () => {
    const view = render(<Header version="0.1.0" model="gpt" workDir="E:\\work" columns={20} rows={6} />);
    expect(view.lastFrame()).not.toContain("/\\_/\\");
    expect(view.lastFrame()).toContain("QiCode v0.1.0");
    const frame = view.lastFrame() ?? "";
    expect(frame.split("QiCode v0.1.0")).toHaveLength(2);
  });

  it("never renders hidden thinking", () => {
    const messages: ConversationMessage[] = [{ role: "assistant", content: [
      { type: "thinking", thinking: "secret thought", signature: "sig", hidden: true },
      { type: "text", text: "visible answer" },
    ] }];
    const view = render(<ChatView messages={messages} />);
    expect(view.lastFrame()).toContain("visible answer");
    expect(view.lastFrame()).not.toContain("secret thought");
  });

  it("reuses the transcript layout while streaming and reflows it on resize", () => {
    const messages: ConversationMessage[] = [{ role: "user", content: [{ type: "text", text: "history" }] }];
    const view = render(<ChatView messages={messages} columns={80} streamingText="first" />);
    const visibleText = vi.spyOn(Conversation, "visibleText");
    try {
      view.rerender(<ChatView messages={messages} columns={80} streamingText="second" />);
      expect(view.lastFrame()).toContain("second");
      expect(visibleText).not.toHaveBeenCalled();
      view.rerender(<ChatView messages={messages} columns={40} streamingText="second" />);
      expect(visibleText).toHaveBeenCalledWith(messages[0]);
      expect(view.lastFrame()).toContain("history");
    } finally {
      visibleText.mockRestore();
      view.unmount();
    }
  });

  it("renders completed assistant Markdown instead of showing source markers", () => {
    const messages: ConversationMessage[] = [{ role: "assistant", content: [
      {
        type: "text",
        text: "### 1. JavaScript history\n\n* **Background**: Netscape\n* Second item",
      },
    ] }];

    const view = render(<ChatView messages={messages} />);
    const frame = view.lastFrame() ?? "";

    expect(frame).toContain("1. JavaScript history");
    expect(frame).toContain("Background: Netscape");
    expect(frame).toContain("• Second item");
    expect(frame).not.toContain("###");
    expect(frame).not.toContain("**");
    expect(frame).not.toContain("    *");
  });

  it("shows unknown usage as dashes", () => {
    const view = render(<StatusBar mode="default" columns={80} />);
    expect(view.lastFrame()).toContain("默认");
    expect(view.lastFrame()).toContain("累计 ↑- ↓-");
    expect(view.lastFrame()?.match(/↑/g)).toHaveLength(1);
    view.unmount();
  });

  it("shows the effective budget source on wide terminals and usage percent on narrow ones", () => {
    const props = { mode: "default", contextTokens: 250, contextWindow: 1000, budgetSource: "override" } as const;
    const view = render(<StatusBar {...props} columns={100} />);
    expect(view.lastFrame()).toContain("(覆盖)");
    view.rerender(<StatusBar {...props} columns={45} />);
    expect(view.lastFrame()).toContain("上下文 25%");
    view.unmount();
  });

  it("shows the active agent iteration in the activity label", () => {
    const view = render(<Activity active label="Iteration 2" startedAt={Date.now()} />);
    expect(view.lastFrame()).toContain("Iteration 2");
  });

  it("shows the live phase and tool count without arguments or private output", () => {
    const tool = { toolId: "one", toolName: "ReadFile", args: { file_path: "secret" }, output: "private" };
    expect(activityLabel("thinking", [], 1)).toBe("模型思考中 · 第 1 轮");
    expect(activityLabel("streaming", [], 2)).toBe("接收回复 · 第 2 轮");
    expect(activityLabel("processing", [tool])).toBe("准备 ReadFile");
    expect(activityLabel("processing", [tool, { ...tool, running: true }, { ...tool, running: true }], 3)).toBe("执行 ReadFile 等 2 项 · 第 3 轮");
  });

  it("keeps a step visible in wide activity rows without displacing the phase on narrow terminals", () => {
    const plan = [{ step: "定位声明", status: "completed" as const }, { step: "接入任务面板", status: "in_progress" as const }];
    expect(activityLabel("waiting", [], 2, plan, 100)).toContain("计划 1/2 · 进行中 接入任务面板");
    expect(activityLabel("waiting", [], 2, plan, 40)).toBe("等待模型 · 第 2 轮");
  });

  it.each([1, 2])("keeps the last answer visible with only %i chat rows", (height) => {
    const view = render(<ChatView messages={[{ role: "assistant", content: [{ type: "text", text: "第一行\n最后一行" }] }]} maxHeight={height} />);
    expect(view.lastFrame()).toContain("最后一行");
    expect(view.lastFrame()?.split("\n").length).toBeLessThanOrEqual(height);
    view.unmount();
  });

  it("removes terminal control sequences while preserving newlines and tabs", () => {
    expect(sanitizeTerminalText("safe\u001b[31mred\u001b[0m\n\ttext\u0000")).toBe("safered\n\ttext");
  });

  it("keeps the dynamic input box inside a narrow terminal width", () => {
    const view = render(<InputBox columns={20} onSubmit={() => {}} />);
    view.stdin.write("abcdefghijklmnopqrstu");

    const lines = (view.lastFrame() ?? "").split("\n");
    expect(Math.max(...lines.map((line) => line.length))).toBeLessThanOrEqual(19);
    expect(view.lastFrame()).toContain(">");
    expect(view.lastFrame()).not.toMatch(/[╭╮╰╯─]/);
  });

  it("reports failed queue recovery without replacing the current draft", async () => {
    const queued = "x".repeat(1024 * 1024);
    const restoreResult = vi.fn();
    const view = render(<InputBox onSubmit={() => {}} onDequeueNext={(restore) => restoreResult(restore(queued))} />);
    try {
      view.stdin.write("existing draft");
      await vi.waitFor(() => expect(view.lastFrame()).toContain("existing draft"));
      view.stdin.write("\x1bu");
      await vi.waitFor(() => expect(restoreResult).toHaveBeenCalledWith(false));
      expect(view.lastFrame()).toContain("existing draft");
    } finally { view.unmount(); }
  });

  it("uses dedicated transcript keys without taking editor navigation keys", async () => {
    const messages: ConversationMessage[] = [];
    for (let index = 0; index < 12; index += 1) {
      messages.push(
        { role: "user", content: [{ type: "text", text: `question-${index}` }] },
        { role: "assistant", content: [{ type: "text", text: `answer-${index}` }] },
      );
    }
    const view = render(<ChatView messages={messages} maxHeight={5} />);

    view.stdin.write("\u001b[1;5H");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(view.lastFrame()).toContain("question-0");

    view.stdin.write("\u001b[1;5F");
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(view.lastFrame()).toContain("answer-11");
    view.unmount();
  });

  it("opens a failed command's log in place, pages it, and restores the prior view", async () => {
    const workDir = mkdtempSync(join(tmpdir(), "qicode-tool-log-"));
    const dir = join(workDir, ".qicode", "tool_results");
    mkdirSync(dir, { recursive: true });
    const logPath = join(dir, `command-${randomUUID()}.log`);
    const first = "first log page\n";
    writeFileSync(logPath, `${first}${"a".repeat(8191 - first.length)}中文\nsecond log page`);
    const messages: ConversationMessage[] = [
      { role: "assistant", content: [{ type: "tool_use", id: "cmd", name: "Bash", input: { command: "command" } }] },
      { role: "user", content: [{ type: "tool_result", toolUseId: "cmd", content: "failure preview", isError: true, display: { logPath, exitCode: 1 } }] },
      { role: "assistant", content: [{ type: "text", text: "last assistant answer" }] },
    ];
    const view = render(<ChatView messages={messages} workDir={workDir} columns={80} maxHeight={9} />);
    try {
      expect(view.lastFrame()).toContain("退出码 1");
      expect(view.lastFrame()).toContain("failure preview");
      view.stdin.write("\x1bo");
      await vi.waitFor(() => expect(view.lastFrame()).toContain("first log page"));
      view.stdin.write("\x1b[6;3~");
      await vi.waitFor(() => expect(view.lastFrame()).toContain("文\n"));
      expect(view.lastFrame()).toContain("second log page");
      view.stdin.write("\x1bo");
      await vi.waitFor(() => expect(view.lastFrame()).toContain("last assistant answer"));
      expect(view.lastFrame()).not.toContain("second log page");
    } finally { view.unmount(); }
  });

  it("shows slash completion candidates for a command prefix", async () => {
    const view = render(
      <InputBox
        commands={createDefaultRegistry().listCommands()}
        onSubmit={() => {}}
      />,
    );

    view.stdin.write("/s");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(view.lastFrame()).toContain("/status");
    expect(view.lastFrame()).toContain("/session");
    view.unmount();
  });

  it("shows the active permission mode in the status bar", () => {
    const view = render(
      <StatusBar mode="acceptEdits" />,
    );
    expect(view.lastFrame()).toContain("自动编辑");
    expect(view.lastFrame()).toContain("Ctrl+C 两次退出");
    view.unmount();
  });

  it("supports HITL keyboard selection and escape denial", async () => {
    const actions: string[] = [];
    const view = render(
      <PermissionDialog
        toolName="WriteFile"
        argsSummary="a.txt"
        reason="Mode: default"
        onComplete={(action) => actions.push(action)}
      />,
    );

    expect(view.lastFrame()).toContain("需要授权");
    view.stdin.write("\u001b[B");
    await new Promise((resolve) => setTimeout(resolve, 0));
    view.stdin.write("\r");
    expect(actions).toEqual(["allowAlways"]);
    view.unmount();

    const denyView = render(
      <PermissionDialog
        toolName="WriteFile"
        argsSummary="a.txt"
        reason="Mode: default"
        onComplete={(action) => actions.push(action)}
      />,
    );
    denyView.stdin.write("\u001b[B");
    denyView.stdin.write("\u001b[B");
    await new Promise((resolve) => setTimeout(resolve, 0));
    denyView.stdin.write("\r");
    expect(actions).toEqual(["allowAlways", "deny"]);
    denyView.unmount();
  });
});
