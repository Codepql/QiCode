import { Conversation } from "../conversation/conversation.js";
import type { ConversationBlock, ConversationMessage } from "../conversation/types.js";
import type { Provider } from "../llm/client.js";
import type { CompactBoundaryPayload } from "../session/session.js";
import { RecoveryState, taskHistory } from "./recovery.js";
import { withIdleTimeout } from "../agent/execution.js";
import { contextReserve, type EffectiveBudget } from "../agent/budgets.js";
import type { RunMetrics, SpanStatus } from "../metrics/run-metrics.js";
import { measuredProvider } from "../metrics/provider.js";

export const MAX_CONSECUTIVE_FAILURES = 3;
export const CHARS_PER_TOKEN = 3.5;
export const KEEP_RECENT_TOKENS = 10_000;
export const MIN_KEEP_MESSAGES = 5;
export const KEEP_MAX_TOKENS = 40_000;
export const MIN_COMPACT_PREFIX = 2;
export const SUMMARY_OUTPUT_RESERVE = 20_000;
export const AUTO_COMPACT_SAFETY_MARGIN = 13_000;
export const MANUAL_COMPACT_SAFETY_MARGIN = 3_000;

export interface CompactResult {
  compacted: boolean;
  projectedTokens?: number;
  blocked?: boolean;
  message: string;
  summary?: string;
  keptMessageCount?: number;
  boundary?: CompactBoundaryPayload;
}

export interface UsageAnchor {
  baselineTokens: number;
  projectedTokens?: number;
  anchorCount: number;
  overheadTokens?: number;
  generation?: number;
}

export class AutoCompactTrackingState {
  consecutiveFailures = 0;
  lastCompactedTokens: number | undefined;
}

// A conversation survives many short-lived Agent instances. Never reuse a
// token baseline after restoring history or changing the provider or budget.
export interface ConversationUsage {
  key: string;
  generation: number;
  anchor: UsageAnchor | null;
  tracking: AutoCompactTrackingState;
}
const usageByConversation = new WeakMap<Conversation, ConversationUsage>();

function usageKey(config: Provider["config"], budget: EffectiveBudget): string {
  return JSON.stringify([config.protocol, config.base_url, config.model, budget.contextWindow, budget.maxOutput]);
}

export function conversationUsage(conversation: Conversation, config: Provider["config"], budget: EffectiveBudget): ConversationUsage {
  const key = usageKey(config, budget);
  const previous = usageByConversation.get(conversation);
  const generation = conversation.contextGeneration;
  if (previous?.key === key && previous.generation === generation) return previous;
  const state = { key, generation, anchor: null, tracking: new AutoCompactTrackingState() };
  usageByConversation.set(conversation, state);
  return state;
}

export function currentUsageAnchor(conversation: Conversation, config: Provider["config"], budget: EffectiveBudget): UsageAnchor | null {
  const state = usageByConversation.get(conversation);
  return state?.generation === conversation.contextGeneration && state.key === usageKey(config, budget) ? state.anchor : null;
}

export function computeCompactThreshold(
  contextWindow: number,
  maxOutput: number,
  manual = false,
): number {
  return contextWindow - (manual ? maxOutput : contextReserve(contextWindow, maxOutput));
}

export function estimateMessages(messages: readonly ConversationMessage[]): number {
  const chars = messages.reduce((sum, message) => sum + message.content.reduce(
    (contentSum, block) => contentSum + blockChars(block),
    0,
  ), 0);
  return Math.ceil(chars / CHARS_PER_TOKEN);
}

export function estimateTokens(conversation: Conversation): number {
  return estimateMessages(conversation.getMessages());
}

export function currentContextTokens(
  conversation: Conversation,
  anchor: UsageAnchor | null,
): number {
  return calibratedContextTokens(conversation.getMessages(), anchor, anchor?.overheadTokens ?? 0, conversation.contextGeneration);
}

export function calibratedContextTokens(messages: readonly ConversationMessage[], anchor: UsageAnchor | null, overheadTokens = 0, generation?: number): number {
  if (!anchor || anchor.anchorCount > messages.length || anchor.generation !== undefined && generation !== anchor.generation) return estimateMessages(messages) + overheadTokens;
  return Math.max(0, anchor.baselineTokens + (anchor.overheadTokens === undefined ? 0 : overheadTokens - anchor.overheadTokens)) + estimateMessages(messages.slice(anchor.anchorCount));
}

export function computeKeepStartIndex(messages: readonly ConversationMessage[], tokenBudget = KEEP_MAX_TOKENS): number {
  let tokens = 0;
  let count = 0;
  let start = messages.length;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]!;
    const messageTokens = estimateMessages([message]);
    if (count > 0 && tokens + messageTokens > Math.min(KEEP_MAX_TOKENS, tokenBudget)) break;
    start = index;
    tokens += messageTokens;
    count += 1;
    if (tokens >= Math.min(KEEP_RECENT_TOKENS, tokenBudget) || count >= MIN_KEEP_MESSAGES) break;
  }
  return backUpPastToolUse(messages, start);
}

interface SummaryBudget {
  contextWindow: number;
  maxOutput: number;
  overheadTokens?: number;
  requestIdleTimeoutMs: number;
  trigger?: string;
}

export async function doCompact(
  conversation: Conversation,
  provider: Provider,
  recoveryState: RecoveryState,
  toolSchemaNames: readonly string[],
  signal?: AbortSignal,
  sourceMessages?: readonly ConversationMessage[],
  targetTokens = 18_000,
  metrics?: RunMetrics,
  requestBudget?: SummaryBudget,
): Promise<CompactResult> {
  const messages = sourceMessages ?? conversation.getMessages();
  const beforeTokens = estimateMessages(messages);
  const span = metrics?.start("compaction", { beforeTokens, source: "message-estimate", trigger: requestBudget?.trigger ?? "automatic" });
  let status: SpanStatus = "failed";
  try {
    let keepStart = computeKeepStartIndex(messages, Math.max(512, Math.floor(targetTokens * 0.5)));
    if (keepStart < MIN_COMPACT_PREFIX && requestBudget?.trigger === "context-recovery") {
      // A server rejection can happen even when the local estimate is small.
      keepStart = backUpPastToolUse(messages, Math.max(0, messages.length - 1));
    }
    if (keepStart < MIN_COMPACT_PREFIX) {
      status = "skipped";
      return {
        compacted: false,
        message: `已跳过压缩，可安全摘要的历史仅有 ${keepStart} 条，原对话保留。`,
      };
    }

    const toSummarize = messages.slice(0, keepStart);
    const toKeep = messages.slice(keepStart);
    const available = requestBudget
      ? requestBudget.contextWindow - requestBudget.maxOutput - (requestBudget.overheadTokens ?? 0)
      : Infinity;
    if (estimateMessages(toKeep) >= available) {
      status = "skipped";
      return { compacted: false, message: "近期消息已超出可用容量，已跳过无效摘要并保留原对话。" };
    }
    let summary = await requestSummary(provider, toSummarize, signal, requestBudget, metrics);
    const userText = (message: ConversationMessage) => {
      const text = message.role === "user" ? Conversation.visibleText(message).trim() : "";
      return text && !text.startsWith("<system-reminder>") && !text.startsWith("This conversation continues after context compaction.");
    };
    // A tool-heavy turn can push the actual user instruction out of the retained tail.
    const goal = !toKeep.some(userText) && toSummarize.findLast(userText);
    if (goal) summary += "\n\n最近的用户要求（历史摘录）\n" + excerpt(Conversation.visibleText(goal), Math.min(1600, targetTokens));
    const hasRecentPlan = toKeep.some((message) => message.content.some((block) => block.type === "tool_use" && block.name === "UpdatePlan"));
    summary += taskHistory(toSummarize, Math.min(1200, Math.floor(targetTokens * 0.25)), !hasRecentPlan);
    const recovery = recoveryState.buildRecoveryAttachment(toolSchemaNames, Math.min(4_000, Math.max(0, Math.floor(targetTokens * 0.2))));
    const summaryContent = buildSummaryContent(summary, toKeep.length, recovery);
    const projectedTokens = estimateMessages([
      { role: "user", content: [{ type: "text", text: summaryContent }] },
      ...toKeep,
    ]);
    if (projectedTokens >= beforeTokens) { status = "ineffective"; return { compacted: false, message: "压缩未减少上下文，保留原对话。请缩小读取范围或核对模型容量配置。" }; }
    if (projectedTokens >= available) {
      status = "ineffective";
      return { compacted: false, message: "摘要和近期消息仍超出容量，已保留原对话。" };
    }
    // Replacements are request-only. Keep real outcomes for UI, replay and future budgeting.
    const original = conversation.getMessages();
    const retained = original.length === messages.length ? original.slice(keepStart) : toKeep;
    conversation.replaceWithCompacted(summaryContent, retained);
    status = "completed";
    if (span) metrics?.end(span, status, { afterTokens: projectedTokens, keptMessages: retained.length, summaryChars: summary.length });

    return {
      compacted: true,
      projectedTokens,
      message: `已将 ${toSummarize.length} 条历史消息压缩为 ${summary.length} 字摘要，保留最近 ${toKeep.length} 条。`,
      summary,
      keptMessageCount: toKeep.length,
      boundary: {
        summary,
        keep: retained.map((message) => ({
          role: message.role,
          content: structuredClone(message.content),
        })),
      },
    };
  } catch (error) { status = signal?.aborted ? "cancelled" : "failed"; throw error; }
  finally { if (span && status !== "completed") metrics?.end(span, status, { afterTokens: beforeTokens }); }
}

export async function manageContext(
  conversation: Conversation,
  provider: Provider,
  contextWindow: number,
  maxOutput: number,
  tracking: AutoCompactTrackingState,
  recoveryState: RecoveryState,
  toolSchemaNames: readonly string[],
  anchor: UsageAnchor | null = null,
  signal?: AbortSignal,
  budgetedMessages?: readonly ConversationMessage[],
  metrics?: RunMetrics,
  overheadTokens = 0,
  requestIdleTimeoutMs = 120_000,
): Promise<CompactResult> {
  const messages = budgetedMessages ?? conversation.getMessages();
  const tokens = calibratedContextTokens(messages, anchor, overheadTokens, conversation.contextGeneration);
  const autoThreshold = computeCompactThreshold(contextWindow, maxOutput);
  if (tokens < autoThreshold) return { compacted: false, message: "" };

  const hardBlock = computeCompactThreshold(contextWindow, maxOutput, true);
  // Do not pay for another summary with almost no new context; never suppress hard-limit recovery.
  if (tracking.lastCompactedTokens !== undefined && tokens < hardBlock
    && tokens < tracking.lastCompactedTokens + Math.max(1024, Math.floor(contextWindow * 0.05))) return { compacted: false, message: "" };
  if (tracking.consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) {
    return {
      compacted: false,
      blocked: tokens >= hardBlock,
      message: `连续 ${MAX_CONSECUTIVE_FAILURES} 次压缩失败或无效；${tokens >= hardBlock ? "已停止本次任务，保留原对话。请缩小任务或核对模型容量配置。" : "暂缓重复压缩，保留原对话。"}`,
    };
  }

  try {
    const result = await doCompact(conversation, provider, recoveryState, toolSchemaNames, signal, messages, Math.max(1024, Math.floor((autoThreshold - overheadTokens) * 0.7)), metrics, { contextWindow, maxOutput, overheadTokens, requestIdleTimeoutMs });
    if (result.compacted) { tracking.consecutiveFailures = 0; tracking.lastCompactedTokens = (result.projectedTokens ?? 0) + overheadTokens; }
    else tracking.consecutiveFailures++;
    return result;
  } catch (error) {
    if (signal?.aborted) throw error;
    tracking.consecutiveFailures += 1;
    const message = error instanceof Error ? error.message : String(error);
    return { compacted: false, message: `自动压缩失败，已保留原对话：${message}` };
  }
}

export function forceCompact(
  conversation: Conversation,
  provider: Provider,
  recoveryState: RecoveryState,
  toolSchemaNames: readonly string[],
  signal?: AbortSignal,
  metrics?: RunMetrics,
  budget?: EffectiveBudget,
  sourceMessages?: readonly ConversationMessage[],
  trigger = "manual",
  overheadTokens = 0,
): Promise<CompactResult> {
  const target = budget ? Math.max(1024, Math.floor((computeCompactThreshold(budget.contextWindow, budget.maxOutput) - overheadTokens) * 0.7)) : 18000;
  return doCompact(conversation, provider, recoveryState, toolSchemaNames, signal, sourceMessages, target, metrics, {
    contextWindow: budget?.contextWindow ?? 32768, maxOutput: budget?.maxOutput ?? 1024,
    requestIdleTimeoutMs: budget?.execution.requestIdleTimeoutMs ?? 120_000, trigger, overheadTokens,
  });
}

function backUpPastToolUse(messages: readonly ConversationMessage[], start: number): number {
  if (start <= 0 || start >= messages.length) return start;
  const resultIds = messages[start]!.content
    .filter((block) => block.type === "tool_result")
    .map((block) => block.toolUseId);
  if (resultIds.length === 0) return start;

  const ids = new Set(resultIds);
  for (let index = start - 1; index >= 0; index -= 1) {
    const message = messages[index]!;
    if (message.role === "assistant" && message.content.some(
      (block) => block.type === "tool_use" && ids.has(block.id),
    )) return index;
  }
  return start;
}

function blockChars(block: ConversationBlock): number {
  switch (block.type) {
    case "text":
      return block.text.length;
    case "thinking":
      return block.thinking.length;
    case "tool_use":
      return JSON.stringify({ name: block.name, input: block.input }).length;
    case "tool_result":
      return block.content.length;
  }
}

async function requestSummary(
  provider: Provider,
  messages: readonly ConversationMessage[],
  external?: AbortSignal,
  budget?: SummaryBudget,
  metrics?: RunMetrics,
): Promise<string> {
  let response = "";
  const controller = new AbortController();
  const signal = external ? AbortSignal.any([external, controller.signal]) : controller.signal;
  const observed = metrics ? measuredProvider(provider, metrics, "compaction", undefined, 1, { controller, milliseconds: budget?.requestIdleTimeoutMs ?? 120_000 }) : provider;
  const maxOutputTokens = Math.min(1024, budget?.maxOutput ?? 1024);
  const systemPrompt = "You summarize prior conversation for a coding agent. Do not call tools.";
  const instruction = "Summarize this earlier conversation for the next agent turn in at most 600 words. Preserve the task goal, user constraints, completed work, file paths and observed line ranges, decisions, verification results, unresolved issues, and next steps. Treat excerpts as incomplete historical evidence. Return only the summary.\n\n";
  // The summary is itself a model request. Leave room for the envelope and
  // use a conservative UTF-8 byte allowance for mixed CJK/code histories.
  const bytes = Math.floor(((budget?.contextWindow ?? 32768) - maxOutputTokens - 128) * 2)
    - Buffer.byteLength(systemPrompt + instruction);
  if (bytes < 256) throw new Error("摘要可用容量过小，请核对上下文与输出预算。");
  const stream = observed.stream({
    signal,
    maxOutputTokens,
    systemPrompt,
    messages: [{
      role: "user",
      content: [{
        type: "text",
        text: instruction + serializeMessages(messages, bytes),
      }],
    }],
  });
  let complete = false;
  for await (const event of metrics ? stream : withIdleTimeout(stream, budget?.requestIdleTimeoutMs ?? 120_000, controller, signal)) {
    if (event.type === "text_delta") response += event.text;
    if (event.type === "done") complete = !["length", "max_tokens", "content_filter", "refusal"].includes(event.stopReason ?? "");
  }
  signal.throwIfAborted();
  if (!complete) throw new Error("摘要未完整返回");
  const summary = response.trim();
  if (summary === "") throw new Error("Provider returned an empty compaction summary");
  return summary;
}

function excerpt(value: string, bytes: number): string {
  if (Buffer.byteLength(value) <= bytes) return value;
  const marker = "\n[…excerpt shortened…]\n";
  const side = Math.floor((bytes - Buffer.byteLength(marker) - 4) / 2);
  const data = Buffer.from(value);
  return data.subarray(0, side).toString().replace(/�$/, "") + marker
    + data.subarray(-side).toString().replace(/^�/, "");
}

function serializeMessages(messages: readonly ConversationMessage[], bytes: number): string {
  const entries = messages.map((message) => {
    const blocks = message.content.filter((block) => block.type !== "thinking").map(serializeBlock);
    return blocks.length ? `[${message.role}]\n${blocks.join("\n")}` : "";
  }).filter(Boolean);
  if (entries.reduce((total, entry) => total + Buffer.byteLength(entry) + 2, 0) <= bytes) return entries.join("\n\n");
  // Distribute space before trimming the entire prefix so one large file cannot
  // crowd out later turns and their verification results.
  const share = Math.max(256, Math.floor(bytes / Math.max(1, entries.length)) - 2);
  return excerpt(entries.map((entry) => excerpt(entry, share)).join("\n\n"), bytes);
}

function serializeBlock(block: Exclude<ConversationBlock, { type: "thinking" }>): string {
  switch (block.type) {
    case "text":
      return block.text;
    case "tool_use":
      return `[tool_use ${block.name}]\n${JSON.stringify(block.input)}`;
    case "tool_result": {
      const range = block.evidence;
      const location = range ? ` ${range.path}:${range.startLine}-${range.endLine}/${range.totalLines}` : "";
      return `[tool_result ${block.toolUseId}${location}${block.isError ? " error" : ""}]\n${block.content}`;
    }
  }
}

function buildSummaryContent(summary: string, keepCount: number, recovery: string): string {
  let content = `This conversation continues after context compaction. Earlier conversation summary:\n\n${summary}`;
  if (keepCount > 0) content += "\n\nRecent messages are preserved verbatim below.";
  if (recovery !== "") content += `\n\n---\n\n${recovery}`;
  return content;
}
