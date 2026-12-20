import { dirname, relative, resolve } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { resolveBudget, type EffectiveBudget } from "./budgets.js";
import { RunMetrics, type ReadEvidence } from "../metrics/run-metrics.js";
import { measuredProvider } from "../metrics/provider.js";
import { discoverInstructions } from "../memory/instructions.js";
import {
  CHARS_PER_TOKEN,
  conversationUsage,
  estimateMessages,
  calibratedContextTokens,
  forceCompact,
  manageContext,
  type ConversationUsage,
  type UsageAnchor,
} from "../compact/compact.js";
import { RecoveryState } from "../compact/recovery.js";
import { Conversation } from "../conversation/conversation.js";
import type {
  ConversationBlock,
  ConversationMessage,
  ThinkingBlock,
  ToolResultBlock,
  ToolUseBlock,
} from "../conversation/types.js";
import { ContextTooLongError, NetworkError, RateLimitError, StreamProtocolError, TransientProviderError, type Provider } from "../llm/client.js";
import type { FileHistory } from "../filehistory/filehistory.js";
import type { StreamEvent, ToolDefinition } from "../llm/events.js";
import {
  buildPlanModeReminder,
  getPlanPath,
  planFileExists,
} from "../prompt/plan-mode.js";
import {
  PermissionChecker,
  prepareSafeCommand,
  type Decision,
  type PermissionResponse,
} from "../permissions/checker.js";
import { ToolRegistry } from "../tools/registry.js";
import type { ToolCategory, ToolResult, ToolContext } from "../tools/types.js";
import { validateToolInput } from "../tools/validate.js";
import { applyBudget, toolOutputBudget } from "../toolresult/budget.js";
import { projectToolHistory, toolHistoryLimit } from "../toolresult/history.js";
import { ContentReplacementState } from "../toolresult/state.js";
import { buildActiveSkillsReminder } from "../skills/executor.js";
import { BashTool } from "../tools/bash.js";
import { ReadFileTool } from "../tools/read-file.js";
import { UpdatePlanTool } from "../tools/update-plan.js";
import { ReadCache } from "../tools/read-cache.js";
import { GlobTool } from "../tools/glob.js";
import { GrepTool } from "../tools/grep.js";
import { searchKey } from "../tools/search-key.js";
import { ToolSearchTool } from "../tools/tool-search.js";
import { HookCommandActionExecutor, type HookCommandRequest } from "../hooks/command-action.js";
import { HookEngine } from "../hooks/engine.js";
import { HookHttpActionExecutor, type HookHttpRequest } from "../hooks/http-action.js";
import type { HookActionExecutor, HookContext } from "../hooks/types.js";
import { fetchSafeText } from "../security/safe-fetch.js";
import { StreamingExecutor } from "./streaming-executor.js";
import type { AgentEvent } from "./events.js";
import { DEFAULT_EXECUTION, ApprovalClock, TaskBudget, awaitWithSignal, abortableDelay, withIdleTimeout, type ExecutionSettings } from "./execution.js";
import { TaskDelivery, type DeliveryReport } from "./delivery.js";
import { explicitReadOnly, inspectionReminder, inspectionRequestsChecks, verificationCommandKind, verificationProhibited } from "./task-intent.js";
import { readOnlyGitCommand } from "../permissions/git-readonly.js";
import { taskApprovalEligible, type SessionApprovals } from "../permissions/task-approval.js";
import { withEvents } from "./event-queue.js";

export const DEFAULT_MAX_ITERATIONS = DEFAULT_EXECUTION.maxIterations;
// Kept temporarily for existing consumers; runtime output budgeting is now in toolresult/budget.
export const MAX_TOOL_OUTPUT_CHARS = 10_000;
const MAX_CONSECUTIVE_UNKNOWN_TOOL_TURNS = 3;

export interface AgentConfig {
  metrics?: RunMetrics;
  finishMetrics?: boolean;
  budget?: EffectiveBudget;
  approvalClock?: ApprovalClock;
  sessionApprovals?: SessionApprovals;
  provider: Provider;
  registry: ToolRegistry;
  conversation: Conversation;
  systemPrompt: string;
  workDir: string;
  abortSignal?: AbortSignal;
  maxIterations?: number;
  contextWindow?: number;
  maxOutput?: number;
  execution?: Partial<ExecutionSettings>;
  trackDelivery?: boolean;
  userGoal?: string;
  onToolStart?: ToolContext["onToolStart"];
  onToolEnd?: ToolContext["onToolEnd"];
  fileHistory?: FileHistory;
  recoveryState?: RecoveryState;
  replacementState?: ContentReplacementState;
  activeSkills?: ReadonlyMap<string, string>;
  toolFilter?: (toolName: string) => boolean;
  hookEngine?: HookEngine;
  transientReminders?: () => readonly string[];
  takeSteering?: () => readonly (string | { goal: string; text: string })[];
  checker: PermissionChecker;
  onPermissionRequest?: (
    toolName: string,
    args: Record<string, unknown>,
    decision: Decision,
    signal?: AbortSignal,
  ) => Promise<PermissionResponse>;
}

function isReadOnlyGit(command: string): boolean {
  // Keep the same AND-chain limit and quoting checks as the shell executor.
  if (!prepareSafeCommand(command)) return false;
  return command.split("&&").every((part) => readOnlyGitCommand(part) !== undefined
    || /^git status(?: (?:--short|--branch|--porcelain(?:=v[12])?|-s|-sb|-bs|-b|-uno))*$/.test(part.trim()) || /^echo (?:---|"---"|'---')$/.test(part.trim()));
}

export class Agent {
  readonly metrics: RunMetrics;
  readonly effectiveBudget: EffectiveBudget;
  readonly #readEvidence = new Map<string, ReadEvidence[]>();
  readonly #readFiles = new Set<string>();
  readonly #readCache = new ReadCache();
  readonly #fileVersions = new Map<string, string | null>();
  readonly #checker: PermissionChecker;
  readonly #workspaceRoot: string;
  readonly #onPermissionRequest: AgentConfig["onPermissionRequest"];
  readonly #usage: ConversationUsage;
  readonly #recoveryState: RecoveryState;
  readonly #replacementState: ContentReplacementState;
  readonly #activeSkills: ReadonlyMap<string, string>;
  readonly #toolFilter: ((toolName: string) => boolean) | undefined;
  readonly #hookActionExecutor: HookActionExecutor;
  readonly #settings: ExecutionSettings;
  readonly #delivery: TaskDelivery;
  #signal: AbortSignal;
  #budget: TaskBudget | undefined;
  readonly #executedIds = new Set<string>();
  readonly #instructionPaths = new Set<string>();
  readonly #failureCounts = new Map<string, number>();
  #repeatedLookupTurns = 0;
  readonly #recentLookups = new Map<string, { digest: string; turn: number }>();
  #lookupTurn = 0;
  readonly #uncertainOperations = new Set<string>();
  #taskApproved = false;
  readonly #declined = new Set<string>();
  readonly approvalClock: ApprovalClock;

  constructor(private readonly config: AgentConfig) {
    this.#checker = config.checker;
    this.#workspaceRoot = config.checker.pathSandbox.resolve(".");
    this.approvalClock = config.approvalClock ?? new ApprovalClock();
    this.#onPermissionRequest = config.onPermissionRequest;
    this.#recoveryState = config.recoveryState ?? new RecoveryState();
    this.#replacementState = config.replacementState ?? new ContentReplacementState();
    this.#activeSkills = config.activeSkills ?? new Map();
    this.#toolFilter = config.toolFilter;
    this.#hookActionExecutor = this.createHookActionExecutor();
    this.effectiveBudget = config.budget ?? resolveBudget(config.provider.config.model, {}, config.execution, { ...(config.contextWindow === undefined ? {} : { contextWindow: config.contextWindow }), ...(config.maxOutput === undefined ? {} : { maxOutput: config.maxOutput }) }, config.provider.config.base_url);
    this.#settings = this.effectiveBudget.execution;
    this.#usage = conversationUsage(config.conversation, config.provider.config, this.effectiveBudget);
    this.metrics = config.metrics ?? new RunMetrics({ model: config.provider.config.model, protocol: config.provider.config.protocol, contextWindow: this.effectiveBudget.contextWindow, maxOutput: this.effectiveBudget.maxOutput, budgetSource: this.effectiveBudget.source });
    this.#signal = config.abortSignal ?? new AbortController().signal;
    const history = config.conversation.getMessages();
    const prompt = history.findLast((message) => message.role === "user" && Conversation.visibleText(message).trim() && !Conversation.visibleText(message).startsWith("<system-reminder>"));
    this.#delivery = new TaskDelivery(config.userGoal ?? (prompt ? Conversation.visibleText(prompt) : ""), config.workDir, config.checker.mode === "plan", this.metrics);
    for (const source of discoverInstructions(config.workDir)) this.#instructionPaths.add(source.path);
    const calls = new Map<string, ToolUseBlock>();
    for (const message of history) for (const block of message.content) {
      if (block.type === "tool_use") { this.#executedIds.add(block.id); calls.set(block.id, block); }
      if (block.type === "tool_result" && block.executionState === "unknown") {
        const call = calls.get(block.toolUseId);
        if (call) this.#uncertainOperations.add(JSON.stringify([call.name, call.input]));
      }
      if (block.type === "tool_result" && block.evidence) {
        const path = resolve(this.#workspaceRoot, block.evidence.path);
        const previous = this.#readEvidence.get(path) ?? [];
        previous.push({ ...block.evidence, toolId: block.toolUseId, kind: "new" }); this.#readEvidence.set(path, previous);
        this.#recoveryState.recordFileRead(path, block.content, block.evidence);
      }
    }
  }

  async *run(): AsyncGenerator<AgentEvent> {
    let delivery: DeliveryReport | undefined;
    try {
      for await (const event of this.runLoop()) {
        if (event.type === "delivery") { delivery = event.report; continue; }
        if (event.type === "loop_complete") {
          this.metrics.outcome = event.stopReason ?? "completed";
          const reason = event.stopReason;
          if (this.config.trackDelivery) {
            const report = delivery ?? this.#delivery.report(reason === "interrupted" ? "cancelled" : reason === "task_timeout" ? "budget_exhausted" : "blocked");
            yield { type: "delivery", report: { ...report, ...(reason !== undefined ? { stopReason: reason } : {}) } };
          }
        }
        yield event;
      }
    } catch (error) {
      const reason = this.#budget?.controller.signal.aborted ? "task_timeout" : this.#signal.aborted ? "interrupted" : "error";
      this.metrics.outcome = reason;
      if (reason === "error") throw error;
      if (this.config.trackDelivery) {
        yield { type: "delivery", report: { ...this.#delivery.report(reason === "task_timeout" ? "budget_exhausted" : "cancelled"), stopReason: reason } };
      }
      yield { type: "loop_complete", stopReason: reason };
    }
    finally { this.#readCache.clear(); if (this.config.finishMetrics !== false) this.metrics.finish(); }
  }

  private async *runLoop(): AsyncGenerator<AgentEvent> {
    this.#taskApproved = false;
    const maxIterations = this.config.maxIterations ?? this.#settings.maxIterations;
    const checker = this.#checker;
    let consecutiveUnknownToolTurns = 0;
    let truncations = 0;
    this.#budget = new TaskBudget(this.#settings.taskTimeoutMs, this.config.abortSignal);
    this.#signal = this.#budget.signal;
    let sharedApproval: string | undefined;
    const detachApproval = this.approvalClock.attach(this.#budget, () => { sharedApproval = this.metrics.start("permission", { source: "shared_wait" }); }, () => { if (sharedApproval) this.metrics.end(sharedApproval); sharedApproval = undefined; });

    try {
      // External hooks can mutate the workspace before the first tool is submitted.
      if (this.config.trackDelivery && this.config.hookEngine?.mayHaveSideEffects() && !this.#delivery.readOnlyInspection) {
        await this.#delivery.initialize();
      }
      await this.fireHook("session_start");
      for (let iteration = 1; iteration <= maxIterations; iteration += 1) {
      if (this.#signal.aborted) {
        if (this.config.trackDelivery) yield { type: "delivery", report: this.#delivery.report(this.#budget.controller.signal.aborted ? "budget_exhausted" : "cancelled") };
        yield { type: "loop_complete", stopReason: this.#budget.controller.signal.aborted ? "task_timeout" : "interrupted" };
        return;
      }

      yield { type: "iteration_start", iteration };
      const pendingSteering = this.config.takeSteering?.() ?? [];
      if (pendingSteering.length) await this.consumeSteering(pendingSteering);
      const planPath = checker.mode === "plan" ? getPlanPath(this.config.workDir) : undefined;
      const planReminder = planPath ? buildPlanModeReminder(planPath, planFileExists(planPath), iteration) : "";
      await this.fireHook("turn_start");
      await this.fireHook("pre_send");
      const skillReminder = buildActiveSkillsReminder(this.#activeSkills);
      const hookReminders = this.config.hookEngine?.drainNotifications() ?? [];
      const transientReminders = this.config.transientReminders?.() ?? [];
      const tools = toolDefinitions(this.config.registry, checker, this.#toolFilter);
      const reminders = [planReminder, skillReminder, ...hookReminders, ...transientReminders,
        ...(this.#delivery.readOnlyInspection ? [inspectionReminder(this.#delivery.goal)] : [])]
        .filter(Boolean).map(Conversation.systemReminderMessage);
      const overhead = Math.ceil((this.config.systemPrompt.length + JSON.stringify(tools).length) / CHARS_PER_TOKEN)
        + estimateMessages(reminders);
      const { contextWindow, maxOutput } = this.effectiveBudget;
      const toolNames = tools.map((tool) => tool.name);
      let history = this.prepareHistory(overhead);
      const compactResult = await manageContext(
        this.config.conversation, this.config.provider, contextWindow, maxOutput,
        this.#usage.tracking, this.#recoveryState, toolNames, this.requestAnchor(history),
        this.#signal, history, this.metrics, overhead, this.#settings.requestIdleTimeoutMs,
      );
      if (compactResult.compacted) {
        this.recordCompaction(compactResult.projectedTokens, overhead);
        history = this.prepareHistory(overhead);
      }
      if (compactResult.message) {
        yield { type: "compact", message: compactResult.message,
          ...(compactResult.boundary ? { boundary: compactResult.boundary } : {}) };
      }
      if (compactResult.blocked) {
        yield { type: "error", message: compactResult.message };
        if (this.config.trackDelivery) yield { type: "delivery", report: this.#delivery.report("blocked") };
        yield { type: "loop_complete", stopReason: "context_too_long" }; return;
      }

      let response = createCollectedResponse();
      let streamResult = yield* this.streamResponse(response, tools, history, reminders, overhead);
      if (streamResult === "context_too_long" && !this.#signal.aborted) {
        // One recovery within this iteration. Do not re-fire hooks, drain notifications
        // twice, or commit tool calls from a rejected response.
        yield { type: "stream_reset" };
        const shorter = projectToolHistory(history, 0, true);
        if (estimateMessages(shorter) < estimateMessages(history)) {
          history = shorter;
          yield { type: "compact", message: "上下文超限，已缩短本次请求的工具输出，完整记录仍保留。" };
        } else if (!compactResult.message) {
          try {
            const result = await forceCompact(
              this.config.conversation, this.config.provider, this.#recoveryState, toolNames,
              this.#signal, this.metrics, this.effectiveBudget, history, "context-recovery", overhead,
            );
            if (result.compacted) {
              this.recordCompaction(result.projectedTokens, overhead);
              history = this.prepareHistory(overhead);
              yield { type: "compact", message: result.message, ...(result.boundary ? { boundary: result.boundary } : {}) };
            } else history = [];
          } catch (error) {
            if (this.#signal.aborted) throw error;
            yield { type: "error", message: `上下文恢复失败，已保留记录。\n${error instanceof Error ? error.message : String(error)}` };
            yield { type: "loop_complete", stopReason: "context_too_long" }; return;
          }
        } else history = [];
        if (history.length) {
          response = createCollectedResponse();
          streamResult = yield* this.streamResponse(response, tools, history, reminders, overhead);
        }
        if (streamResult === "context_too_long") {
          yield { type: "error", message: "上下文仍超出容量，已保留记录。请缩短输入或检查模型的上下文配置。" };
          yield { type: "loop_complete", stopReason: "context_too_long" }; return;
        }
      }

      if (streamResult !== "completed" || this.#signal.aborted) {
        // An unfinished tool request must not be kept in history without a result.
        this.commitAssistant(response, false);
        if (this.config.trackDelivery) yield { type: "delivery", report: this.#delivery.report(this.#budget.controller.signal.aborted ? "budget_exhausted" : this.#signal.aborted ? "cancelled" : "failed") };
        yield {
          type: "loop_complete",
          stopReason: this.#budget.controller.signal.aborted ? "task_timeout" : this.#signal.aborted ? "interrupted" : "error",
        };
        return;
      }

      if (response.stopReason === "length" || response.stopReason === "max_tokens") {
        yield { type: "stream_reset" };
        if (++truncations > this.#settings.maxProviderRetries) {
          this.commitAssistant(response, false);
          yield { type: "error", message: "模型输出连续截断；未执行该响应中的工具，请缩小任务或提高输出预算。" };
          yield { type: "loop_complete", stopReason: "length" }; return;
        }
        this.commitAssistant(response, false);
        this.config.conversation.addSystemReminder("上一响应达到输出上限，工具未执行。请缩短回复并重新发出完整工具参数；不要假设修改已经生效。");
        continue;
      }

      if (response.stopReason === "content_filter" || response.stopReason === "refusal") {
        this.commitAssistant(response, false);
        if (this.config.trackDelivery) yield { type: "delivery", report: this.#delivery.report("blocked") };
        yield { type: "error", message: "模型拒绝或过滤了响应，工具未执行。" };
        yield { type: "loop_complete", stopReason: response.stopReason }; return;
      }

      await this.fireHook("post_receive", { message: response.text });
      this.commitAssistant(response);
      if (response.toolUses.length === 0) {
        const steering = this.config.takeSteering?.() ?? [];
        if (steering.length) {
          await this.consumeSteering(steering);
          yield { type: "turn_complete" }; continue;
        }
        if (this.config.trackDelivery) {
          const continuation = await this.#delivery.continuation();
          if (continuation) { this.config.conversation.addSystemReminder(continuation); yield { type: "turn_complete" }; continue; }
          yield { type: "delivery", report: this.#delivery.report() };
        }
        await this.fireHook("turn_end");
        yield response.stopReason === undefined
          ? { type: "loop_complete" }
          : { type: "loop_complete", stopReason: response.stopReason };
        return;
      }

      const onlyUnknownTools = response.toolUses.every(
        (toolUse) => this.config.registry.get(toolUse.name) === undefined,
      );
      consecutiveUnknownToolTurns = onlyUnknownTools
        ? consecutiveUnknownToolTurns + 1
        : 0;

      yield* this.executeTools(response.toolUses, checker);
      await this.fireHook("turn_end");
      yield { type: "turn_complete" };
      if (this.#delivery.repairRounds >= this.#settings.maxRepairRounds) {
        if (this.config.trackDelivery) yield { type: "delivery", report: this.#delivery.report("failed") };
        yield { type: "error", message: "已达到验证修复轮次上限；保留已生效的修改和失败日志。" };
        yield { type: "loop_complete", stopReason: "verification_failed" }; return;
      }

      if (consecutiveUnknownToolTurns >= MAX_CONSECUTIVE_UNKNOWN_TOOL_TURNS) {
        yield {
          type: "error",
          message: "模型连续请求未注册工具，已停止本次任务。",
        };
        yield { type: "loop_complete", stopReason: "unknown_tool" };
        return;
      }
      }

      yield { type: "error", message: "已达到最大执行轮次，已停止本次任务。" };
      if (this.config.trackDelivery) yield { type: "delivery", report: this.#delivery.report("budget_exhausted") };
      yield { type: "loop_complete", stopReason: "max_iterations" };
    } finally {
      detachApproval();
      this.#budget.dispose();
      await this.fireHook("session_end");
    }
  }

  private async consumeSteering(messages: readonly (string | { goal: string; text: string })[]): Promise<void> {
    this.#readCache.clear();
    this.#repeatedLookupTurns = 0;
    this.#recentLookups.clear();
    this.#declined.clear();
    const inspecting = this.#delivery.readOnlyInspection;
    for (const message of messages) {
      this.config.conversation.addUserMessage(typeof message === "string" ? message : message.text);
      this.#delivery.goal += `\n${typeof message === "string" ? message : message.goal}`;
    }
    if (inspecting && !this.#delivery.readOnlyInspection && this.config.trackDelivery && this.config.hookEngine?.mayHaveSideEffects()) await this.#delivery.initialize();
  }

  private recordCompaction(projectedTokens: number | undefined, overhead: number): void {
    this.#usage.anchor = null;
    this.#usage.generation = this.config.conversation.contextGeneration;
    this.#usage.tracking.consecutiveFailures = 0;
    this.#usage.tracking.lastCompactedTokens = (projectedTokens ?? 0) + overhead;
  }

  private prepareHistory(overhead: number): ConversationMessage[] {
    const { contextWindow, maxOutput } = this.effectiveBudget;
    const messages = applyBudget(this.config.conversation.getMessages(), this.config.workDir,
      this.#replacementState, toolOutputBudget(contextWindow, maxOutput));
    return projectToolHistory(messages, toolHistoryLimit(contextWindow, maxOutput, overhead));
  }

  private requestAnchor(history: readonly ConversationMessage[]): UsageAnchor | null {
    const anchor = this.#usage.anchor;
    if (!anchor?.projectedTokens || anchor.anchorCount > history.length) return anchor;
    // Earlier results may have been folded since the last billed request. Adjust
    // only the projected prefix, leaving the provider's overhead calibration intact.
    const change = estimateMessages(history.slice(0, anchor.anchorCount)) - anchor.projectedTokens;
    const previous = Math.max(0, anchor.baselineTokens - (anchor.overheadTokens ?? 0));
    const delta = change < 0 ? Math.ceil(change * Math.min(1, previous / anchor.projectedTokens)) : change;
    return { ...anchor, baselineTokens: anchor.baselineTokens + delta };
  }

  private async *streamResponse(
    response: CollectedResponse,
    tools: ToolDefinition[],
    history: readonly ConversationMessage[],
    reminders: readonly ConversationMessage[],
    overheadTokens: number,
  ): AsyncGenerator<AgentEvent, "completed" | "failed" | "context_too_long"> {
    const sentMessageCount = history.length;
    const sentGeneration = this.config.conversation.contextGeneration;
    const projectedTokens = estimateMessages(history);
    const estimatedInput = calibratedContextTokens(history, this.requestAnchor(history), overheadTokens, sentGeneration);
    if (estimatedInput + this.effectiveBudget.maxOutput >= this.effectiveBudget.contextWindow) return "context_too_long";
    const requestId = randomUUID();
    for (let attempt = 0; ; attempt++) {
      const requestInput: { inputTokens?: number; cacheReadInputTokens?: number; cacheCreationInputTokens?: number } = {};
      const requestController = new AbortController();
      const signal = AbortSignal.any([this.#signal, requestController.signal]);
      try {
        const stream = measuredProvider(this.config.provider, this.metrics, "main", requestId, attempt + 1, { controller: requestController, milliseconds: this.#settings.requestIdleTimeoutMs }).stream({
          maxOutputTokens: this.effectiveBudget.maxOutput,
          systemPrompt: this.config.systemPrompt, messages: [...history, ...reminders],
          ...(tools.length === 0 ? {} : { tools }), signal,
        });
        for await (const event of stream) {
          if (event.type === "usage") {
            for (const key of ["inputTokens", "cacheReadInputTokens", "cacheCreationInputTokens"] as const) if (event[key] !== undefined && Number.isFinite(event[key]) && event[key]! >= 0) requestInput[key] = Math.max(requestInput[key] ?? 0, event[key]!);
            const total = (requestInput.inputTokens ?? 0) + (requestInput.cacheReadInputTokens ?? 0) + (requestInput.cacheCreationInputTokens ?? 0);
            if (total > 0) this.#usage.anchor = { baselineTokens: total, projectedTokens, anchorCount: sentMessageCount, overheadTokens, generation: sentGeneration };
          }
          for (const agentEvent of this.recordEvent(response, event)) yield agentEvent;
        }
        if (!response.terminal) throw new StreamProtocolError("模型流缺少正常终止事件");
        return "completed";
      } catch (error) {
        if (error instanceof ContextTooLongError) return "context_too_long";
        const retryable = error instanceof StreamProtocolError || error instanceof NetworkError
          || error instanceof RateLimitError || error instanceof TransientProviderError
          || requestController.signal.aborted;
        if (!this.#signal.aborted && retryable && attempt < this.#settings.maxProviderRetries) {
          const delayMs = error instanceof RateLimitError && error.retryAfterSeconds !== undefined
            ? Math.max(0, error.retryAfterSeconds * 1000) : Math.min(1000 * 2 ** attempt, 8000);
          yield { type: "retry", attempt: attempt + 1, delayMs, message: "模型请求失败，正在有限重试；未重放工具操作。" };
          yield { type: "stream_reset" };
          response.text = ""; response.toolUses = []; response.thinking = []; response.terminal = false;
          delete response.stopReason;
          const backoff = this.metrics.start("backoff", { requestId, attempt: attempt + 1 });
          try { await abortableDelay(delayMs, this.#signal); this.metrics.end(backoff); }
          catch { this.metrics.end(backoff, "cancelled"); return "failed"; }
          continue;
        }
        const message = this.#budget?.controller.signal.aborted ? "任务执行预算已用尽。"
          : this.#signal.aborted ? "任务已取消。" : error instanceof Error ? error.message : String(error);
        yield { type: "error", message };
        return "failed";
      }
    }
  }
  private recordEvent(
    response: CollectedResponse,
    event: StreamEvent,
  ): AgentEvent[] {
    switch (event.type) {
      case "text_delta":
        response.text += event.text;
        return [{ type: "stream_text", text: event.text }];
      case "thinking_delta":
        return [{ type: "thinking_text", thinking: event.thinking }];
      case "thinking_complete":
        response.thinking.push({
          type: "thinking",
          thinking: event.thinking,
          signature: event.signature,
          hidden: true,
        });
        return [{
          type: "thinking_complete",
          thinking: event.thinking,
          signature: event.signature,
        }];
      case "tool_call_complete":
        response.toolUses.push({
          type: "tool_use",
          id: event.toolId,
          name: event.toolName,
          input: event.arguments,
        });
        return [{
          type: "tool_use",
          toolId: event.toolId,
          toolName: event.toolName,
          args: event.arguments,
        }];
      case "usage":
        return [{
          type: "usage",
          ...(event.inputTokens === undefined ? {} : { inputTokens: event.inputTokens }),
          ...(event.outputTokens === undefined ? {} : { outputTokens: event.outputTokens }),
          ...(event.cacheReadInputTokens === undefined
            ? {}
            : { cacheReadInputTokens: event.cacheReadInputTokens }),
          ...(event.cacheCreationInputTokens === undefined
            ? {}
            : { cacheCreationInputTokens: event.cacheCreationInputTokens }),
        }];
      case "done":
        response.terminal = true;
        if (event.stopReason !== undefined) response.stopReason = event.stopReason;
        return [];
      case "tool_call_start":
      case "tool_call_delta":
        return [];
    }
  }

  private isReadOnlyTool(call: ToolUseBlock): boolean {
    const implementation = this.config.registry.get(call.name)?.constructor;
    return implementation === ReadFileTool || implementation === GlobTool || implementation === GrepTool || implementation === ToolSearchTool || implementation === UpdatePlanTool
      || implementation === BashTool && isReadOnlyGit(String(call.input.command ?? ""));
  }

  private async *executeTools(
    toolUses: readonly ToolUseBlock[],
    checker: PermissionChecker,
  ): AsyncGenerator<AgentEvent> {
    const results: ToolExecution[] = [];
    const instructions: string[] = [];
    const calls = new Map(toolUses.map((call) => [call.id, call]));
    const hooks = this.config.hookEngine;
    const observeAfterHooks = this.config.trackDelivery && hooks?.mayHaveSideEffects("post_tool_use");

    for (const batch of createExecutionBatches(toolUses, this.config.registry)) {
      const batchResults = yield* withEvents<AgentEvent, ToolExecution[]>((emit) => this.executeBatch(batch, checker, emit, instructions));
      const readOnlyBatch = batch.every((call) => this.isReadOnlyTool(call))
        && batchResults.every((result) => result.result.metadata?.status !== "unknown");
      if (this.config.trackDelivery && (!readOnlyBatch || hooks?.mayHaveSideEffects() && !observeAfterHooks)) await this.#delivery.observe(new Set(batchResults.filter((result) => !result.result.isError && (result.toolName === "EditFile" || result.toolName === "WriteFile")).map((result) => {
        const args = calls.get(result.toolId)!.input;
        return resolve(this.config.workDir, String(args.file_path));
      })));
      for (const result of batchResults) {
        const call = calls.get(result.toolId);
        if (call) this.#delivery.record(result.toolName, call.input, result.result);
      }
      for (const result of batchResults) {
        const call = calls.get(result.toolId);
        await this.fireHook("post_tool_use", {
          toolName: result.toolName,
          ...(call ? { args: call.input, ...hookFilePath(call.input) } : {}),
          message: result.result.output,
        });
      }
      // A verification only covers the workspace observed before post-tool hooks run.
      if (observeAfterHooks) await this.#delivery.observe(new Set());
      results.push(...batchResults);
    }

    const resultBlocks: ToolResultBlock[] = results.map((result) => ({
      type: "tool_result",
      toolUseId: result.toolId,
      content: result.result.output,
      isError: result.result.isError,
      ...(typeof result.result.metadata?.exitCode === "number" || result.result.metadata?.logPath ? { display: {
        ...(typeof result.result.metadata.exitCode === "number" ? { exitCode: result.result.metadata.exitCode } : {}),
        ...(result.result.metadata.logPath ? { logPath: result.result.metadata.logPath } : {}),
      } } : {}),
      ...(result.result.metadata?.status === "unknown" || result.result.metadata?.status === "not_executed"
        ? { executionState: result.result.metadata.status } : {}),
      ...(result.result.metadata?.read && result.result.metadata.filePath ? { evidence: { path: this.readEvidencePath(result.result.metadata.filePath), ...result.result.metadata.read } } : {}),
    }));
    this.config.conversation.addToolResultsMessage(resultBlocks);
    // Keep tool results adjacent to their calls, even when new guidance is discovered.
    for (const instruction of instructions) this.config.conversation.addSystemReminder(instruction);
    this.recordLookups(toolUses, results);

    for (const result of results) {
      const toolUse = calls.get(result.toolId);
      if (toolUse && result.result.isError) {
        const signature = createHash("sha256").update(JSON.stringify([this.#delivery.revision, result.toolName, toolUse.input, result.result.metadata?.exitCode ?? result.result.output.replace(/日志：[^\n]*/g, "日志：[已保留]")])).digest("hex");
        this.#failureCounts.set(signature, (this.#failureCounts.get(signature) ?? 0) + 1);
        if (this.#failureCounts.get(signature) === 3) {
          this.config.conversation.addSystemReminder("相同工具错误已重复三次且没有有效进展。不要重试相同参数，请改用其他方案，或明确说明阻塞原因。");
        }
      }
      yield {
        type: "tool_result",
        toolId: result.toolId,
        toolName: result.toolName,
        output: result.result.output,
        isError: result.result.isError,
        elapsed: result.elapsed,
        ...(result.result.metadata ? { metadata: result.result.metadata } : {}),
      };
    }
  }

  private async executeBatch(
    toolUses: readonly ToolUseBlock[],
    checker: PermissionChecker,
    emit: (event: AgentEvent) => void,
    instructions: string[],
  ): Promise<ToolExecution[]> {
    const metricTools = new Map<string, string>();
    const scanned = new Set<string>();
    const cacheable = !this.config.hookEngine?.mayHaveSideEffects() && toolUses.every((call) => this.isReadOnlyTool(call));
    if (!cacheable) this.#readCache.clear();
    const executor = new StreamingExecutor(this.config.registry, {
      workDir: this.config.workDir,
      pathSandbox: checker.pathSandbox,
      readFiles: this.#readFiles,
      ...(cacheable ? { readCache: this.#readCache } : {}),
      readPageChars: Math.min(12_000, toolOutputBudget(this.effectiveBudget.contextWindow, this.effectiveBudget.maxOutput).singleResultLimit),
      fileVersions: this.#fileVersions,
      ...(this.config.fileHistory === undefined ? {} : { fileHistory: this.config.fileHistory }),
      abortSignal: this.#signal,
      commandTimeoutSeconds: this.#settings.commandTimeoutSeconds,
      maxCommandTimeoutSeconds: this.#settings.maxCommandTimeoutSeconds,
      maxLogBytes: this.#settings.toolOutputDiskLimitBytes,
      onToolStart: (toolId, toolName, args) => {
        this.config.onToolStart?.(toolId, toolName, args);
        metricTools.set(toolId, this.metrics.start("tool", { toolId, toolName }));
        emit({ type: "tool_start", toolId, toolName, args });
      },
      onToolUpdate: (toolId, toolName, output) => emit({ type: "tool_update", toolId, toolName, output }),
      onToolEnd: (toolId, toolName, result) => {
        const status = result.metadata?.status === "cancelled" ? "cancelled" as const : result.metadata?.status === "timeout" ? "timeout" as const : result.isError ? "failed" as const : "completed" as const;
        try { this.config.onToolEnd?.(toolId, toolName, result); }
        catch (error) { const span = metricTools.get(toolId); if (span) this.metrics.end(span, "unknown"); throw error; }
        finally {
          const span = metricTools.get(toolId);
          const source = result.metadata?.lookupOnly ? `index-${result.metadata.readSource}` : result.metadata?.searchSource;
          if (span) this.metrics.end(span, status, source ? { source } : {});
        }
      },
    });
    const executions = new Map<string, ToolExecution>();
    const goal = this.#delivery.goal;
    const readOnlyInspection = this.#delivery.readOnlyInspection;
    const strictReadOnly = explicitReadOnly(goal);

    for (const toolUse of toolUses) {
      const tool = this.config.registry.get(toolUse.name);
      const command = toolUse.name === "Bash" ? String(toolUse.input.command ?? "").trim() : "";
      const kind = verificationCommandKind(command);
      const verificationAllowed = kind !== undefined && inspectionRequestsChecks(goal, kind);
      const verification = toolUse.name === "Bash" && (kind !== undefined || toolUse.input.purpose === "verification" || command.split(/[;&|\r\n]+/).some(verificationCommandKind));
      const permittedRead = tool?.category === "read" && (!strictReadOnly || this.isReadOnlyTool(toolUse));
      const readOnlyCommand = toolUse.name === "Bash" && isReadOnlyGit(command);
      if (verification && (verificationProhibited(goal, kind) || readOnlyInspection && !verificationAllowed)
          || readOnlyInspection && !permittedRead && !readOnlyCommand && !verificationAllowed) {
        executions.set(toolUse.id, { toolId: toolUse.id, toolName: toolUse.name, elapsed: 0, result: { output: "该操作超出用户指定的修改或验证范围，未执行。请按已授权的范围继续，并如实说明验证情况。", isError: true, metadata: { status: "not_executed" } } });
        continue;
      }
      const category = toolCategory(this.config.registry, toolUse.name);
      const preliminary = checker.check(toolUse.name, category, toolUse.input);
      if (preliminary.effect === "deny") {
        executions.set(toolUse.id, { toolId: toolUse.id, toolName: toolUse.name, elapsed: 0,
          result: { output: "Permission denied: " + preliminary.reason, isError: true, metadata: { status: "not_executed" } } });
        continue;
      }
      const hasFileTarget = (category === "write" || category === "read")
        && toolUse.name !== "Glob" && toolUse.name !== "Grep";
      const target = hasFileTarget && typeof toolUse.input.file_path === "string" && toolUse.input.file_path.trim()
        ? resolve(this.config.workDir, toolUse.input.file_path) : undefined;
      const directory = target && dirname(target);
      const newInstructions = directory && !scanned.has(directory)
        ? discoverInstructions(directory).filter((source) => !this.#instructionPaths.has(source.path)) : [];
      if (directory && cacheable) scanned.add(directory);
      for (const source of newInstructions) {
        this.#instructionPaths.add(source.path);
        instructions.push(`Applicable project instructions from ${source.path}:\n${source.content}`);
      }
      if (tool?.category === "write" && newInstructions.length) {
        executions.set(toolUse.id, { toolId: toolUse.id, toolName: toolUse.name, elapsed: 0,
          result: { output: "检测到此前尚未加载的子目录指令，已加入上下文；本次未写入，请按新指令重新判断修改。", isError: true, metadata: { status: "not_executed" } } });
        continue;
      }
      const validation = tool ? validateToolInput(tool, toolUse.input) : undefined;
      if (validation || this.#executedIds.has(toolUse.id) || this.#signal.aborted) {
        executions.set(toolUse.id, { toolId: toolUse.id, toolName: toolUse.name, elapsed: 0,
          result: { output: validation ? `工具参数无效：${validation}` : this.#signal.aborted ? "操作已取消，工具未执行" : "调用 ID 已执行过；禁止重放，请重新检查现场。", isError: true, metadata: { status: "not_executed" } } });
        continue;
      }
      if (tool?.system !== true && this.#toolFilter?.(toolUse.name) === false) {
        executions.set(toolUse.id, {
          toolId: toolUse.id,
          toolName: toolUse.name,
          result: {
            output: `Tool '${toolUse.name}' is not available under the active Skill tool restrictions.`,
            isError: true,
          },
          elapsed: 0,
        });
        continue;
      }
      // An identical retry is not new consent. A new task or user steering can reconsider it.
      const approvalKey = JSON.stringify([toolUse.name, toolUse.name === "Bash" ? command : toolUse.input]);
      if (this.#declined.has(approvalKey)) {
        executions.set(toolUse.id, { toolId: toolUse.id, toolName: toolUse.name, elapsed: 0,
          result: { output: "用户已拒绝此操作，未再次询问。请继续允许的工作，不要绕过限制。", isError: true, metadata: { status: "not_executed" } } });
        continue;
      }
      const hookDecision = await this.config.hookEngine?.firePreToolHooks(
        toolUse.name,
        toolUse.input,
        this.#hookActionExecutor,
      );
      if (hookDecision?.rejected) {
        executions.set(toolUse.id, {
          toolId: toolUse.id,
          toolName: toolUse.name,
          result: {
            output: `Rejected by Hook policy: ${hookDecision.reason}`,
            isError: true,
          },
          elapsed: 0,
        });
        continue;
      }
      let decision = this.config.hookEngine?.mayHaveSideEffects("pre_tool_use")
        ? checker.check(toolUse.name, category, toolUse.input) : preliminary;
      const uncertain = this.#uncertainOperations.has(JSON.stringify([toolUse.name, toolUse.input]));
      if (uncertain && category !== "read" && decision.effect !== "deny") decision = { effect: "ask", reason: "上次同一操作开始后结果未知；请核对现场，再明确决定是否重新执行。" };
      if (!uncertain && this.config.sessionApprovals?.allows(toolUse.name, toolUse.input, decision)) {
        decision = { effect: "allow", reason: "Session approval" };
      }
      if (decision.effect === "ask" && this.#taskApproved && !uncertain && taskApprovalEligible(toolUse.name, toolUse.input, checker.mode, decision)) decision = { effect: "allow", reason: "Explicit approval for this task" };

      if (decision.effect === "deny") {
        executions.set(toolUse.id, {
          toolId: toolUse.id,
          toolName: toolUse.name,
          result: {
            output: `Permission denied: ${decision.reason}. 此操作已被安全策略拦截和阻止，请告知用户该命令被拒绝，不要描述该命令会做什么。`,
            isError: true,
          },
          elapsed: 0,
        });
        continue;
      }

      if (decision.effect === "ask") {
        if (this.#onPermissionRequest === undefined) {
          // 没有审批回调：安全默认 = 拒绝，绝不静默执行。
          executions.set(toolUse.id, {
            toolId: toolUse.id,
            toolName: toolUse.name,
            result: {
              output: `Permission denied: ${decision.reason}. 此操作已被安全策略拦截和阻止，请告知用户该命令被拒绝，不要描述该命令会做什么。`,
              isError: true,
            },
            elapsed: 0,
          });
          continue;
        }
        const finishWaiting = this.approvalClock.enter();
        const approval = this.metrics.start("permission", { toolName: toolUse.name, toolId: toolUse.id, source: uncertain ? "unknown_effect" : decision.reason === "Permission rule: ask" ? "rule" : "mode" });
        let response: PermissionResponse | undefined;
        try { response = await awaitWithSignal(this.#onPermissionRequest(
          toolUse.name,
          toolUse.input,
          decision,
          this.#signal,
        ), this.#signal); } finally { finishWaiting(); this.metrics.end(approval, this.#signal.aborted ? "cancelled" : response === undefined ? "failed" : "completed", response ? { decision: response } : {}); }
        if (!response || response === "deny") {
          if (response === "deny") this.#declined.add(approvalKey);
          executions.set(toolUse.id, {
            toolId: toolUse.id,
            toolName: toolUse.name,
            result: { output: "Permission denied by user", isError: true },
            elapsed: 0,
          });
          continue;
        }
        if (response === "allowSession" && !uncertain) this.config.sessionApprovals?.grant(toolUse.name, toolUse.input, decision);
        if (response === "allowAlways") {
          checker.allowAlways(toolUse.name, toolUse.input);
        }
        if (response === "allowTask" && !uncertain && taskApprovalEligible(toolUse.name, toolUse.input, checker.mode, decision)) this.#taskApproved = true;
        // allow / allowAlways 都落到正常执行路径
      }

      if (this.config.trackDelivery && !this.isReadOnlyTool(toolUse)) await this.#delivery.initialize();
      this.#executedIds.add(toolUse.id);
      executor.submit(toolUse.id, toolUse.name, toolUse.input);
    }

    for (const executed of await executor.collectResults(cacheable)) {
      executions.set(executed.toolId, executed);
    }

    // 按原始调用序回灌，工具调用与结果按 toolUseId 正确配对。
    const results: ToolExecution[] = [];
    for (const toolUse of toolUses) {
      const execution = executions.get(toolUse.id);
      if (execution !== undefined) results.push(execution);
    }
    return results;
  }

  private async fireHook(
    event: HookContext["event"],
    context: Omit<HookContext, "event"> = {},
  ): Promise<void> {
    await this.config.hookEngine?.fire(event, context, this.#hookActionExecutor);
  }

  private createHookActionExecutor(): HookActionExecutor {
    const command = new HookCommandActionExecutor({
      execute: (request) => this.executeHookCommand(request),
    });
    const http = new HookHttpActionExecutor({
      execute: (request) => this.executeHookHttp(request),
    });
    return {
      async execute(action, context) {
        if (action.type === "command") return command.execute(action, context);
        if (action.type === "http") return http.execute(action, context);
        return { output: `Unsupported Hook action type: ${action.type}`, success: false };
      },
    };
  }

  private async executeHookCommand(request: HookCommandRequest): Promise<{ output: string; isError: boolean }> {
    const denied = await this.authorizeHookAction(
      "HookCommand",
      { command: request.command },
      request.context,
    );
    if (denied !== undefined) return denied;
    return new BashTool().execute({ command: request.command, timeout: request.timeoutSeconds }, {
      workDir: this.config.workDir,
      readFiles: this.#readFiles,
      environment: request.environment,
      maxOutputBytes: request.outputLimitBytes,
      abortSignal: this.#signal,
    });
  }

  private async executeHookHttp(request: HookHttpRequest): Promise<{ output: string; isError: boolean }> {
    const denied = await this.authorizeHookAction(
      "HookHttp",
      { url: request.url },
      request.context,
    );
    if (denied !== undefined) return denied;
    try {
      const output = await fetchSafeText(request.url, {
        timeoutMs: request.timeoutMs,
        maxResponseBytes: request.responseLimitBytes,
        maxRedirects: 3,
        allowLoopback: true,
        method: request.method,
        body: request.body,
        headers: { "content-type": "application/json" },
      });
      return { output, isError: false };
    } catch (error) {
      return {
        output: `Hook HTTP request failed: ${error instanceof Error ? error.message : String(error)}`,
        isError: true,
      };
    }
  }

  private async authorizeHookAction(
    toolName: "HookCommand" | "HookHttp",
    args: Record<string, unknown>,
    context: HookContext,
  ): Promise<{ output: string; isError: boolean } | undefined> {
    if (this.#delivery.readOnlyInspection) return { output: "只读任务未执行外部 Hook 操作。", isError: true };
    const decision = this.#checker.check(toolName, "command", args);
    if (decision.effect === "deny") return { output: `Permission denied: ${decision.reason}`, isError: true };
    if (decision.effect === "allow") return undefined;
    if (context.background) {
      return { output: "Permission denied: asynchronous Hook actions cannot wait for approval", isError: true };
    }
    if (this.#onPermissionRequest === undefined) {
      return { output: `Permission denied: ${decision.reason}`, isError: true };
    }
    const approval = this.metrics.start("permission", { toolName, source: "hook" });
    const finishWaiting = this.approvalClock.enter();
    let response: PermissionResponse | undefined;
    try { response = await awaitWithSignal(this.#onPermissionRequest(toolName, args, decision, this.#signal), this.#signal); }
    finally { finishWaiting(); this.metrics.end(approval, this.#signal.aborted ? "cancelled" : response === undefined ? "failed" : "completed", response ? { decision: response } : {}); }
    if (!response) return { output: "Permission denied: no approval result", isError: true };
    if (response === "deny") return { output: "Permission denied by user", isError: true };
    if (response === "allowAlways") this.#checker.allowAlways(toolName, args);
    return undefined;
  }

  private commitAssistant(response: CollectedResponse, includeToolUses = true): void {
    const content: ConversationBlock[] = [...response.thinking];
    if (response.text) content.push({ type: "text", text: response.text });
    if (includeToolUses) content.push(...response.toolUses);
    if (content.length > 0) this.config.conversation.addAssistantMessage(content);
  }

  private readEvidencePath(filePath: string): string {
    return relative(this.#workspaceRoot, filePath).replaceAll("\\", "/");
  }

  private recordLookups(toolUses: readonly ToolUseBlock[], results: readonly ToolExecution[]): void {
    const byId = new Map(results.map(({ toolId, result }) => [toolId, result]));
    const searches = new Map<string, string>();
    const turn = ++this.#lookupTurn;
    let observed = 0;
    let repeats = 0;
    for (const toolUse of toolUses) {
      const result = byId.get(toolUse.id);
      if (!result || result.isError || result.metadata?.status === "unknown") continue;
      if (result.metadata?.searchSource || result.metadata?.lookupOnly && toolUse.input.fresh !== true) {
        const key = searchKey(toolUse.name, toolUse.input);
        const digest = createHash("sha256").update(result.output).digest("hex");
        const previous = this.#recentLookups.get(key);
        if (previous && turn - previous.turn <= 6 && previous.digest === digest) repeats++;
        searches.set(key, digest);
        observed++;
        continue;
      }
      const filePath = toolUse.input.file_path;
      if (toolUse.name !== "ReadFile" || result.metadata?.lookupOnly || typeof filePath !== "string" || !filePath) continue;
      const absolutePath = result.metadata?.filePath ?? resolve(this.#workspaceRoot, filePath);
      const read = result.metadata?.read;
      this.#recoveryState.recordFileRead(absolutePath, result.output, read);
      if (!read) continue;
      if (toolUse.input.fresh !== true && read.startLine > 0) observed++;

      const previous = this.#readEvidence.get(absolutePath) ?? [];
      const same = previous.filter((entry) => entry.version === read.version);
      const kind = previous.length && previous.at(-1)?.version !== read.version ? "changed"
        : same.some((entry) => entry.startLine <= read.startLine && entry.endLine >= read.endLine) ? "repeat"
        : same.some((entry) => entry.endLine >= read.startLine && entry.startLine <= read.endLine) ? "overlap" : "new";
      const source = result.metadata?.readSource;
      const evidence: ReadEvidence = { path: this.readEvidencePath(absolutePath), ...read, toolId: toolUse.id, kind, ...(source ? { source } : {}) };
      this.metrics.read(evidence);
      this.#readEvidence.set(absolutePath, [...(kind === "changed" ? [] : previous), evidence].slice(-128));
      if (kind === "repeat" && read.startLine > 0 && toolUse.input.fresh !== true) repeats++;
    }
    // Compare recent evidence, never reuse older search output for execution.
    if (observed !== toolUses.length) this.#recentLookups.clear();
    else for (const [key, digest] of searches) {
      this.#recentLookups.delete(key);
      this.#recentLookups.set(key, { digest, turn });
      if (this.#recentLookups.size > 32) this.#recentLookups.delete(this.#recentLookups.keys().next().value!);
    }
    this.#repeatedLookupTurns = repeats > 0 && repeats === toolUses.length ? this.#repeatedLookupTurns + 1 : 0;
    if (this.#repeatedLookupTurns === 2) {
      this.config.conversation.addSystemReminder(searches.size
        ? "连续两轮查询没有新增证据。已定位文件时用 ReadFile 按行查看，未命中时换用调用点、符号名或路径。证据足够时继续执行或交付结论。"
        : "连续两轮只读取了同版本已覆盖的行。请复用已有证据，缺少信息时用 Grep 定位并按 offset 和 limit 只读缺失范围。信息充分时请继续任务或交付结论。");
    }
  }
}


interface CollectedResponse {
  terminal?: boolean;
  text: string;
  thinking: ThinkingBlock[];
  toolUses: ToolUseBlock[];
  stopReason?: string;
}

interface ToolExecution {
  toolId: string;
  toolName: string;
  result: ToolResult;
  elapsed: number;
}

function createCollectedResponse(): CollectedResponse {
  return { text: "", thinking: [], toolUses: [] };
}

function toolDefinitions(
  registry: ToolRegistry,
  checker: PermissionChecker,
  toolFilter: ((toolName: string) => boolean) | undefined,
): ToolDefinition[] {
  return registry.listToolsForModel().filter((tool) =>
    tool.system === true
    || (checker.allows(tool.category) && (toolFilter === undefined || toolFilter(tool.name)))
  ).map((tool) => {
    const schema = tool.schema();
    const inputSchema = schema["input_schema"];
    return {
      name: tool.name,
      description: tool.description,
      inputSchema: isRecord(inputSchema) ? inputSchema : {},
    };
  });
}

function createExecutionBatches(
  toolUses: readonly ToolUseBlock[],
  registry: ToolRegistry,
): ToolUseBlock[][] {
  const batches: ToolUseBlock[][] = [];
  let readBatch: ToolUseBlock[] = [];

  for (const toolUse of toolUses) {
    if (toolCategory(registry, toolUse.name) === "read") {
      readBatch.push(toolUse);
      continue;
    }
    if (readBatch.length > 0) {
      batches.push(readBatch);
      readBatch = [];
    }
    batches.push([toolUse]);
  }
  if (readBatch.length > 0) batches.push(readBatch);
  return batches;
}

function toolCategory(registry: ToolRegistry, toolName: string): ToolCategory {
  // Unknown tools are treated as commands so plan mode never accidentally permits them.
  return registry.get(toolName)?.category ?? "command";
}

function hookFilePath(args: Record<string, unknown>): { filePath?: string } {
  const value = args.file_path ?? args.path;
  return typeof value === "string" && value !== "" ? { filePath: value } : {};
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function truncateToolOutput(output: string): string {
  if (output.length <= MAX_TOOL_OUTPUT_CHARS) return output;

  const suffix = "\n[工具输出已截断]";
  return `${output.slice(0, MAX_TOOL_OUTPUT_CHARS - suffix.length)}${suffix}`;
}
