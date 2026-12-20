import React from "react";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { render } from "ink-testing-library";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../../src/tui/app.js";
import { ChoiceDialog } from "../../src/tui/choice-dialog.js";
import { defaultPreferences, loadPreferences, providerKey, savePreferences } from "../../src/tui/preferences.js";
import { saveMessage } from "../../src/session/session.js";
import { sessionCatalog, sessionState, updateSessionState } from "../../src/session/catalog.js";
import type { ProviderConfig } from "../../src/config/types.js";
import type { ChatRequest, Provider } from "../../src/llm/client.js";

const first: ProviderConfig = { name: "first", model: "model-a", protocol: "openai", api_key: "SECRET-A", base_url: "http://unused", thinking: false };
const second: ProviderConfig = { ...first, name: "second", model: "model-b", api_key: "SECRET-B" };
const views: ReturnType<typeof render>[] = [];
afterEach(() => { for (const view of views.splice(0)) view.unmount(); });
const wait = (predicate: () => boolean) => vi.waitFor(() => expect(predicate()).toBe(true), { timeout: 2000, interval: 15 });
function setup(failSecond = false, gate?: Promise<void>) {
  const workDir = mkdtempSync(join(tmpdir(), "qicode-p3-ui-"));
  savePreferences(workDir, { ...defaultPreferences(), preferredProvider: providerKey(first) });
  const requests: { model: string; request: ChatRequest }[] = [];
  const factory = vi.fn(async (config: ProviderConfig) => {
    const provider: Provider = { config, async *stream(request) {
      requests.push({ model: config.model, request });
      if (config === second && failSecond) throw new Error("endpoint offline");
      if (gate && config === first) await gate;
      yield { type: "text_delta", text: "answer" }; yield { type: "done", stopReason: "stop" };
    } };
    return { provider, systemPrompt: "test-system" };
  });
  const view = render(<App providers={[first, second]} workDir={workDir} runtimeFactory={factory} />); views.push(view);
  return { workDir, requests, factory, view, text: () => view.lastFrame() ?? "" };
}

describe("phase three UI", () => {
  it("reopens the last plan offline and only supplies it to an explicit continuation", async () => {
    const { workDir, requests, view, text } = setup();
    const plan = [{ step: "定位入口", status: "completed" }, { step: "核对调用参数", status: "in_progress" }];
    const append = (type: string, data: unknown) => saveMessage(workDir, "saved-plan", {
      role: "system", timestamp: new Date().toISOString(), type, content: JSON.stringify(data),
    });
    append("run_start_v2", { version: 2, limits: "只读分析" });
    append("messages_v2", { version: 2, start: 0, messages: [{ role: "user", content: [{ type: "text", text: "分析调用链" }] }] });
    append("tool_outcome_v2", { id: "p", name: "UpdatePlan", result: { isError: false, output: "ok", metadata: { plan } } });
    view.stdin.write("/resume saved-plan"); view.stdin.write("\r");
    await wait(() => text().includes("上次计划"));
    view.stdin.write("/tasks"); view.stdin.write("\r");
    await wait(() => text().includes("任务面板") && text().includes("核对调用参数"));
    expect(requests).toHaveLength(0);
    view.stdin.write("\x1b");
    await wait(() => !text().includes("任务面板"));
    view.stdin.write("继续"); view.stdin.write("\r");
    await wait(() => requests.length === 1);
    expect(JSON.stringify(requests[0]!.request.messages)).toContain("核对调用参数");
    expect(JSON.stringify(requests[0]!.request.messages)).toContain("只读分析");
    await wait(() => text().includes("answer"));
    view.stdin.write("解释另一个问题"); view.stdin.write("\r");
    await wait(() => requests.length === 2);
    expect(JSON.stringify(requests[1]!.request.messages)).not.toContain("上次模型记录的计划");
  });

  it("shows an active plan in the terminal and opens its checklist from the task panel", async () => {
    const workDir = mkdtempSync(join(tmpdir(), "qicode-plan-ui-"));
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let calls = 0;
    const provider: Provider = { config: first, async *stream() {
      if (++calls === 1) {
        yield { type: "tool_call_complete", toolId: "plan-1", toolName: "UpdatePlan", arguments: { steps: [
          { step: "查找调用点", status: "completed" },
          { step: "核对异常处理", status: "in_progress" },
          { step: "整理结果", status: "pending" },
        ] } };
      } else {
        await gate;
        yield { type: "text_delta", text: "answer" };
      }
      yield { type: "done" };
    } };
    const view = render(<App providers={[first]} workDir={workDir} runtimeFactory={async () => ({ provider, systemPrompt: "offline" })} />);
    views.push(view);
    const text = () => view.lastFrame() ?? "";
    try {
      view.stdin.write("定位异常路径"); view.stdin.write("\r");
      await wait(() => calls === 2 && text().includes("计划 1/3") && text().includes("第 2 轮"));
      view.stdin.write("/tasks"); view.stdin.write("\r");
      await wait(() => text().includes("任务面板") && text().includes("核对异常处理"));
      view.stdin.write("\t");
      await wait(() => text().includes("已完成 查找调用点") && text().includes("待办 整理结果"));
      expect(calls).toBe(2);
    } finally { release(); }
  });

  it("finds commands in Chinese and opens a session picker without contacting the model", async () => {
    const { view, text, requests } = setup();
    view.stdin.write("/");
    await wait(() => text().includes("/resume") && text().includes("/files"));
    expect(text()).not.toContain("/clear");
    view.stdin.write("恢复");
    await wait(() => text().includes("/resume  恢复"));
    view.stdin.write("\t");
    await wait(() => text().includes("> /resume"));
    view.stdin.write("\r");
    await wait(() => text().includes("会话选择"));
    expect(requests).toHaveLength(0);
  });
  it("keeps mistyped commands editable and out of steering, including in a small terminal", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const { view, text, requests } = setup(false, gate);
    try {
      view.stdin.write("定位报错"); view.stdin.write("\r");
      await wait(() => requests.length === 1);
      await wait(() => text().includes("等待模型") && text().includes("第 1 轮"));
      view.stdin.write("/bad-cmd 重要参数"); view.stdin.write("\r");
      await wait(() => text().includes("未知命令") && text().includes("> /bad-cmd 重要参数"));
      expect(text()).not.toContain("当前补充 1");
      view.stdin.write("\x15");
      view.stdin.write("/resume"); view.stdin.write("\r");
      await wait(() => text().includes("暂不可用") && text().includes("> /resume"));
      view.stdin.write("\x15");
      view.stdin.write("保留这个任务"); view.stdin.write("\x1bj");
      await wait(() => text().includes("下一任务 1"));
      Object.defineProperty(view.stdout, "columns", { configurable: true, get: () => 40 });
      Object.defineProperty(view.stdout, "rows", { configurable: true, get: () => 10 });
      view.stdout.emit("resize");
      view.stdin.write("/");
      await wait(() => text().includes("/model") && text().includes("Esc 取消"));
      await wait(() => text().includes("定位报错"));
      expect(text()).toContain("下一任务 1");
      expect(text()).not.toContain("/clear");
      expect(text().split("\n").length).toBeLessThanOrEqual(9);
      view.stdin.write("tasks"); view.stdin.write("\r");
      await wait(() => text().includes("任务面板"));
      expect(requests).toHaveLength(1);
    } finally { release(); }
  });
  it("clears an autosaved draft immediately when its prompt is accepted", async () => {
    const { view, text, workDir, requests } = setup();
    view.stdin.write("autosaved prompt"); await wait(() => text().includes("autosaved prompt"));
    await wait(() => sessionCatalog(workDir).some((card) => card.firstMessage === "autosaved prompt"));
    const id = sessionCatalog(workDir).find((card) => card.firstMessage === "autosaved prompt")!.id;
    expect(sessionState(workDir, id).draft).toBe("autosaved prompt");
    view.stdin.write("\r"); await wait(() => requests.length > 0);
    expect(sessionState(workDir, id).draft).toBe("");
  });
  it("searches 100 choices and previews without triggering selection or leaking keystrokes", async () => {
    const select = vi.fn(); const close = vi.fn();
    const view = render(<ChoiceDialog title="会话" columns={80} maxHeight={12} items={Array.from({ length: 100 }, (_, i) => ({ id: String(i), label: `session-${i}`, detail: `preview-${i}` }))} onSelect={select} onClose={close} />); views.push(view);
    view.stdin.write("session-99"); await wait(() => (view.lastFrame() ?? "").includes("1/100"));
    view.stdin.write("\t"); await wait(() => (view.lastFrame() ?? "").includes("preview-99"));
    expect(select).not.toHaveBeenCalled(); view.stdin.write("\x1b"); await wait(() => (view.lastFrame() ?? "").includes("搜索"));
    view.stdin.write("\r"); await wait(() => select.mock.calls.some(([id]) => id === "99"));
  });
  it("preserves a draft when closing a modal and when switching away and back", async () => {
    const { view, text, workDir } = setup();
    saveMessage(workDir, "past", { role: "user", content: "previous prompt", timestamp: new Date().toISOString() });
    updateSessionState(workDir, "past", { title: "历史标题", draft: "历史草稿" });
    view.stdin.write("新的中文草稿"); await wait(() => text().includes("新的中文草稿"));
    view.stdin.write("\x1bs"); await wait(() => text().includes("会话选择"));
    view.stdin.write("历史标题"); await wait(() => /1\/\d+/.test(text()));
    view.stdin.write("\r"); await wait(() => text().includes("历史草稿"));
    const previous = sessionCatalog(workDir).find((card) => card.id !== "past");
    expect(previous).toBeDefined(); expect(sessionState(workDir, previous!.id).draft).toBe("新的中文草稿");
    view.stdin.write("\x1bs"); await wait(() => text().includes("会话选择"));
    view.stdin.write("新的中文草稿"); await wait(() => text().includes("1/2"));
    view.stdin.write("\r"); await wait(() => text().includes("新的中文草稿") && !text().includes("会话选择"));
  });
  it("switches the next request while retaining visible history and keeping credentials out of UI", async () => {
    const { view, text, requests, workDir } = setup();
    view.stdin.write("hello"); await wait(() => text().includes("hello")); view.stdin.write("\r");
    await wait(() => text().includes("answer"));
    view.stdin.write("\x1bm"); await wait(() => text().includes("选择模型"));
    view.stdin.write("\x1b[B"); view.stdin.write("\r"); await wait(() => text().includes("已切换 second"));
    expect(text()).not.toContain("SECRET"); expect(loadPreferences(workDir).preferences.preferredProvider).toBe(providerKey(second));
    view.stdin.write("continue"); await wait(() => text().includes("continue")); view.stdin.write("\r");
    await wait(() => requests.some((entry) => entry.model === "model-b"));
    const request = requests.find((entry) => entry.model === "model-b")!.request;
    expect(JSON.stringify(request.messages)).toContain("hello");
  });
  it("defers model adoption until a running request finishes", async () => {
    let release!: () => void; const gate = new Promise<void>((resolve) => { release = resolve; });
    const { view, text, requests, factory } = setup(false, gate);
    view.stdin.write("hello"); await wait(() => text().includes("hello")); view.stdin.write("\r");
    await wait(() => requests.length > 0);
    view.stdin.write("\x1bm"); await wait(() => text().includes("选择模型"));
    view.stdin.write("\x1b[B"); view.stdin.write("\r"); await wait(() => text().includes("已登记模型"));
    expect(factory.mock.calls.some(([config]) => config === second)).toBe(false);
    release(); await wait(() => text().includes("已切换 second"));
  });
  it("rolls back a new model after its first failing request", async () => {
    const { view, text, requests, workDir } = setup(true);
    view.stdin.write("\x1bm"); await wait(() => text().includes("选择模型"));
    view.stdin.write("\x1b[B"); view.stdin.write("\r"); await wait(() => text().includes("已切换 second"));
    view.stdin.write("hello"); await wait(() => text().includes("hello")); view.stdin.write("\r");
    await wait(() => text().includes("已回到 model-a"));
    expect(requests.some((entry) => entry.model === "model-b")).toBe(true);
    expect(loadPreferences(workDir).preferences.preferredProvider).toBe(providerKey(first));
  });
  it("saves settings immediately and keeps the original logo on return", async () => {
    const { view, text, workDir } = setup();
    view.stdin.write("\x1bb"); await wait(() => text().includes("偏好设置"));
    view.stdin.write("\r"); await wait(() => loadPreferences(workDir).preferences.compact);
    await wait(() => text().includes("( o.o )"));
    expect(text()).not.toContain("SECRET");
  });
});
