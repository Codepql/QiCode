import type { ConversationMessage, ToolResultBlock } from "../conversation/types.js";
import { CHARS_PER_TOKEN } from "../compact/compact.js";
import { searchKey } from "../tools/search-key.js";

type Evidence = NonNullable<ToolResultBlock["evidence"]>;

export function toolHistoryLimit(contextWindow: number, maxOutput: number, overheadTokens: number): number {
  // Leave space for user instructions, assistant messages and the next tool call.
  return Math.max(0, contextWindow - maxOutput - overheadTokens) * CHARS_PER_TOKEN * 0.6;
}

function covers(later: ToolResultBlock, earlier: Evidence, content: string): boolean {
  const range = later.evidence!;
  if (range.version !== earlier.version || range.startLine > earlier.startLine || range.endLine < earlier.endLine) return false;
  // A truncated preview of a large range need not contain a later page of that range.
  return later.content.startsWith(`${range.startLine}\t`)
    || (content.startsWith("<persisted-output>") && later.content.startsWith("<persisted-output>")
      && range.startLine === earlier.startLine && range.endLine === earlier.endLine);
}

function preview(result: ToolResultBlock, limit: number): string {
  const range = result.evidence;
  const note = range
    ? `[读取结果已缩短，原范围 ${range.startLine}-${range.endLine}/${range.totalLines} 行。需要原文时请按行读取。]`
    : "[工具输出已缩短，仅保留首尾。]";
  const cut = Math.max(1, Math.floor((limit - note.length - 2) / 2));
  return `${result.content.slice(0, cut)}\n${note}\n${result.content.slice(-cut)}`;
}

/** Project a request without changing the transcript, pair IDs, or error evidence. */
export function projectToolHistory(
  messages: readonly ConversationMessage[],
  maxChars: number,
  emergency = false,
): ConversationMessage[] {
  let remaining = maxChars;
  const retained = new Map<string, ToolResultBlock[]>();
  const queries = new Map<string, string>();
  const searchCopies = new Map<string, Map<string, string>>();
  for (const message of messages) for (const block of message.content) {
    if (block.type === "tool_use" && (block.name === "Grep" || block.name === "Glob")) {
      queries.set(block.id, searchKey(block.name, block.input));
    }
  }
  const projected = messages.slice();
  let latestBatch = true;
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]!;
    if (!message.content.some((block) => block.type === "tool_result")) continue;
    for (let j = message.content.length - 1; j >= 0; j--) {
      const block = message.content[j]!;
      if (block.type !== "tool_result") continue;
      let content = block.content;
      if (!block.isError && !block.executionState) {
        const range = block.evidence;
        const newer = range && retained.get(range.path);
        const copy = range && range.startLine > 0 && newer?.find((entry) => covers(entry, range, content));
        const query = queries.get(block.toolUseId);
        const sameSearch = query && searchCopies.get(query)?.get(content);
        if (sameSearch) {
          const note = `[同一搜索结果见后续调用 ${sameSearch}]`;
          if (note.length < content.length) content = note;
        } else if (copy && range) {
          const note = `[同版本第 ${range.startLine}-${range.endLine} 行见后续读取 ${copy.toolUseId}]`;
          if (note.length < content.length) content = note;
        } else if ((emergency || !latestBatch && content.length > remaining) && content.length > 800) {
          content = preview(block, 800);
        } else if (range && range.startLine > 0) {
          const entries = newer ?? [];
          if (entries.length < 64) entries.push(block);
          retained.set(range.path, entries);
        } else if (query && !content.startsWith("<persisted-output>")) {
          const copies = searchCopies.get(query) ?? new Map<string, string>();
          copies.set(content, block.toolUseId);
          searchCopies.set(query, copies);
        }
      }
      remaining -= content.length;
      if (content !== block.content) {
        if (projected[i] === message) projected[i] = { ...message, content: message.content.slice() };
        projected[i]!.content[j] = { ...block, content };
      }
    }
    latestBatch = false;
  }
  return projected;
}
