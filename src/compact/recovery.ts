import type { ConversationMessage, ToolUseBlock } from "../conversation/types.js";
import { verificationCommandKind } from "../agent/task-intent.js";
import { parsePlan, planLines, type PlanStep } from "../tools/update-plan.js";

const RECOVERY_FILE_LIMIT = 5;
const RECOVERY_TOKENS_PER_FILE = 300;
const RECOVERY_SKILLS_BUDGET = 1_000;
const RECOVERY_TOKENS_PER_SKILL = 500;
const RECOVERY_CHARS_PER_TOKEN = 3.5;

/** Derive a small, chronological record from paired calls. Never copy shell arguments or file bodies. */
export function taskHistory(messages: readonly ConversationMessage[], maxChars: number, includePlan = true): string {
  const calls = new Map<string, ToolUseBlock>();
  const recent: string[] = [];
  const reads = new Map<string, string>();
  let plan: PlanStep[] | undefined;
  const label = (value: string) => JSON.stringify(value.length <= 140 ? value : "…" + value.slice(-139));
  for (const message of messages) for (const block of message.content) {
    if (block.type === "tool_use") calls.set(block.id, block);
    if (block.type !== "tool_result") continue;
    const call = calls.get(block.toolUseId);
    if (!call) continue;
    calls.delete(block.toolUseId);
    const state = block.executionState === "unknown" ? "结果未知" : block.executionState === "not_executed" ? "未执行"
      : block.isError ? "失败" : "成功";
    if (includePlan && call.name === "UpdatePlan" && !block.isError && !block.executionState) {
      plan = parsePlan(call.input.steps) ?? plan;
    } else if (call.name === "ReadFile" && block.evidence && !block.isError && !block.executionState) {
      const { path, startLine, endLine } = block.evidence;
      if (!startLine) continue;
      reads.delete(path);
      reads.set(path, `${label(path)} 第 ${startLine}-${endLine} 行`);
      if (reads.size > 5) reads.delete(reads.keys().next().value!);
    } else if ((call.name === "EditFile" || call.name === "WriteFile") && typeof call.input.file_path === "string") {
      recent.push(`${call.name} ${label(call.input.file_path)} ${state}`);
    } else if (call.name === "Bash") {
      const kind = verificationCommandKind(String(call.input.command ?? ""));
      if (!kind && call.input.purpose !== "verification") continue;
      const exit = block.display?.exitCode;
      const outcome = block.executionState ? state : exit === undefined ? "无退出码"
        : `退出码 ${exit}${block.isError && !exit ? "，工具报错" : ""}`;
      recent.push(`${kind ?? "检查"} ${outcome}`);
    }
    if (recent.length > 8) recent.shift();
  }
  let text = "";
  for (const line of recent.reverse()) {
    if (text.length + line.length + 1 > maxChars) break;
    text = "\n" + line + text;
  }
  if (plan) {
    const lines = planLines(plan);
    const open = lines.filter((_, i) => plan![i]!.status !== "completed");
    const heading = "\n历史计划（模型记录）";
    const full = heading + "\n" + lines.join("\n");
    if (text.length + full.length <= maxChars) text += full;
    else if (open.length && text.length + heading.length + open[0]!.length + 1 <= maxChars) {
      text += heading + "\n" + open[0];
    }
  }
  for (const line of Array.from(reads.values()).reverse()) {
    const note = "\n曾读取 " + line;
    if (text.length + note.length <= maxChars) text += note;
  }
  return text ? "\n\n历史操作摘录，按当时结果记录。旧检查不代表当前版本已通过。" + text : "";
}

export interface FileReadRecord {
  path: string;
  content: string;
  timestamp: number;
  evidence?: { version: string; startLine: number; endLine: number; totalLines: number };
}

export interface SkillInvocationRecord {
  name: string;
  body: string;
  timestamp: number;
}

export class RecoveryState {
  readonly #files = new Map<string, FileReadRecord>();
  readonly #skills = new Map<string, SkillInvocationRecord>();

  recordFileRead(path: string, content: string, evidence?: FileReadRecord["evidence"]): void {
    this.#files.delete(path);
    this.#files.set(path, { path, content: truncateByTokens(content, RECOVERY_TOKENS_PER_FILE), timestamp: Date.now(), ...(evidence ? { evidence: { ...evidence } } : {}) });
    if (this.#files.size > RECOVERY_FILE_LIMIT) this.#files.delete(this.#files.keys().next().value!);
  }

  recordSkillInvocation(name: string, body: string): void {
    this.#skills.delete(name);
    this.#skills.set(name, { name, body, timestamp: Date.now() });
  }

  snapshotFiles(limit = RECOVERY_FILE_LIMIT): FileReadRecord[] {
    return [...this.#files.values()].reverse()
      .slice(0, Math.max(0, limit));
  }

  snapshotSkills(): SkillInvocationRecord[] {
    return [...this.#skills.values()].sort((a, b) => b.timestamp - a.timestamp);
  }

  buildRecoveryAttachment(toolSchemaNames: readonly string[], tokenBudget = 4_000): string {
    if (tokenBudget <= 0) return "";
    const sections: string[] = [];
    const files = this.snapshotFiles();
    if (files.length > 0) sections.push(buildFilesSection(files));

    const skills = buildSkillsSection(this.snapshotSkills());
    if (skills !== "") sections.push(skills);

    if (toolSchemaNames.length > 0) {
      sections.push(
        "## Available tools\n\nYou still have access to the following tools:\n\n"
        + toolSchemaNames.map((name) => `- ${name}`).join("\n"),
      );
    }

    if (sections.length === 0) return "";
    const attachment = `${sections.join("\n\n")}\n\n## Note\nThese are bounded snapshots of observed tool results, not complete or current source files. Re-open the relevant lines when needed.`;
    const limit = Math.floor(tokenBudget * RECOVERY_CHARS_PER_TOKEN);
    const note = "\n[Recovery preview shortened; re-open relevant files.]";
    return attachment.length <= limit ? attachment : attachment.slice(0, Math.max(0, limit - note.length)) + note.slice(0, limit);
  }
}

function buildFilesSection(files: readonly FileReadRecord[]): string {
  const entries = files.map((file) => {
    const content = file.content;
    const timestamp = new Date(file.timestamp).toISOString().replace(/\.\d{3}Z$/, "Z");
    const newline = content.endsWith("\n") ? "" : "\n";
    return `### ${file.path} (read ${timestamp})${file.evidence ? `\nObserved lines: ${file.evidence.startLine}-${file.evidence.endLine}/${file.evidence.totalLines}; version: ${file.evidence.version}` : ""}\n\n\`\`\`\n${content}${newline}\`\`\``;
  });
  return "## Recently read files\n\nThese are snapshots from earlier reads. Re-open a file when current bytes are needed.\n\n"
    + entries.join("\n\n");
}

function buildSkillsSection(skills: readonly SkillInvocationRecord[]): string {
  const entries: string[] = [];
  let used = 0;
  for (const skill of skills) {
    const body = truncateByTokens(skill.body, RECOVERY_TOKENS_PER_SKILL);
    const tokens = approxTokens(skill.name) + approxTokens(body) + 8;
    if (used + tokens > RECOVERY_SKILLS_BUDGET) break;
    used += tokens;
    entries.push(`### ${skill.name}\n\n${body}`);
  }
  return entries.length === 0 ? "" : `## Active skills\n\n${entries.join("\n\n")}`;
}

export function approxTokens(value: string): number {
  return value === "" ? 0 : Math.floor(value.length / RECOVERY_CHARS_PER_TOKEN);
}

export function truncateByTokens(value: string, tokenBudget: number): string {
  if (value === "" || tokenBudget <= 0 || approxTokens(value) <= tokenBudget) return value;
  const maxChars = Math.floor(tokenBudget * RECOVERY_CHARS_PER_TOKEN);
  if (maxChars <= 0 || maxChars >= value.length) return value;
  return `${value.slice(0, maxChars)}\n... (content truncated)`;
}
