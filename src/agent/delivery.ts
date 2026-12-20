import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { ToolResult } from "../tools/types.js";
import type { RunMetrics } from "../metrics/run-metrics.js";
import { workspaceState } from "./workspace-state.js";
import { inspectionRequestsChecks, isChangeInspection, verificationCommandKind, verificationProhibited } from "./task-intent.js";

export type DeliveryStatus = "completed" | "unverified" | "failed" | "blocked" | "cancelled" | "budget_exhausted";
export interface VerificationRecord { command: string; revision: number; status: "passed" | "failed" | "blocked"; exitCode: number | null; logPath?: string }
export interface DeliveryReport { status: DeliveryStatus; changedFiles: string[]; initialDirtyFiles: string[]; verifications: VerificationRecord[]; message: string; stopReason?: string; successfulTools?: number; unknownEffects?: boolean }

export class TaskDelivery {
  revision = 0;
  readonly changedFiles = new Set<string>();
  readonly verifications: VerificationRecord[] = [];
  repairRounds = 0;
  toolCount = 0;
  denied = false;
  private unknownEffects = false;
  private successfulTools = 0;
  private reminded = false;
  private initialized = false;
  private readonly failedEdits = new Set<string>();
  private observed: Map<string, string> | undefined;
  private initialDirtyFiles: string[] = [];
  private lastFailedRevision: number | undefined;
  constructor(public goal: string, private readonly workDir: string, private readonly planMode: boolean, private readonly metrics?: RunMetrics) {}
  get readOnlyInspection(): boolean { return isChangeInspection(this.goal); }
  async initialize(): Promise<void> {
    if (this.initialized) return;
    this.initialized = true;
    this.observed = await this.scan("initial");
    this.initialDirtyFiles = [...this.observed?.keys() ?? []];
  }
  async observe(directlyEdited: Set<string>): Promise<void> {
    if (!this.observed) return;
    const current = await this.scan("batch"); if (!current) return;
    const changed = new Set([...current.keys(), ...this.observed.keys()]);
    let shellChange = false;
    for (const file of changed) if (current.get(file) !== this.observed.get(file)) {
      if (!directlyEdited.has(file)) { this.changedFiles.add(file); shellChange = true; }
    }
    if (shellChange) this.revision++;
    this.observed = current;
  }
  private async scan(source: "initial" | "batch"): Promise<Map<string, string> | undefined> {
    const span = this.metrics?.start("workspace_scan", { source });
    const state = await workspaceState(this.workDir);
    if (span) this.metrics?.end(span, state ? "completed" : "failed");
    return state;
  }
  get actionRequested(): boolean {
    return !this.readOnlyInspection && !this.planMode && !/只解释|只规划|先规划|不要修改|仅分析|explain|plan only/i.test(this.goal)
      && /修复|实现|修改|新增|添加|检查|重构|删除|\b(?:fix|implement|edit|update|add|build)\b/i.test(this.goal);
  }
  private get missingEdit(): boolean {
    return this.actionRequested && !this.revision
      && /^(?:请|帮我|请帮我|直接|继续|开始)?\s*(?:修复(?!方案|建议)|修改|新增|添加|重构|删除|实现(?!原理|方式|过程)|fix\b|implement\b|edit\b)/im.test(this.goal);
  }
  record(name: string, args: Record<string, unknown>, result: ToolResult): void {
    if (name === "UpdatePlan") return;
    this.toolCount++;
    if (result.metadata?.status === "unknown") { this.denied = true; this.unknownEffects = true; }
    if (!result.isError) this.successfulTools++;
    if (result.isError && /Permission denied|Rejected by Hook|not available/.test(result.output)) this.denied = true;
    if (name === "EditFile" || name === "WriteFile") {
      const path = resolve(this.workDir, String(args.file_path));
      if (result.isError) {
        if (!this.readOnlyInspection) this.failedEdits.add(path);
      } else {
        this.failedEdits.delete(path);
        this.revision++;
        this.changedFiles.add(result.metadata?.filePath ?? String(args.file_path));
      }
    }
    if (name === "Bash" && (args.purpose === "verification" || verificationCommandKind(String(args.command)))) {
      const code = result.metadata?.exitCode;
      const status = code === undefined || code === null ? "blocked" : result.isError || code !== 0 ? "failed" : "passed";
      this.verifications.push({ command: String(args.command), revision: this.revision, status, exitCode: code ?? null,
        ...(result.metadata?.logPath ? { logPath: result.metadata.logPath } : {}) });
      if (status === "failed" && this.revision > 0 && this.lastFailedRevision !== this.revision) { this.repairRounds++; this.lastFailedRevision = this.revision; }
    }
  }
  async continuation(): Promise<string | undefined> {
    if (this.reminded || this.denied || this.planMode || this.readOnlyInspection) return;
    if (this.failedEdits.size) {
      this.reminded = true;
      return "仍有文件编辑失败。请根据对应工具错误修正后再试，遵守用户限制，不重复相同的失败操作。无法处理时说明未完成的文件和原因。";
    }
    if (!this.actionRequested) return;
    if (this.missingEdit && this.toolCount && this.successfulTools) {
      this.reminded = true;
      return "当前只取得了工具执行记录，尚未确认用户要求的文件改动。请核对目标并完成必要修改，若无需修改或无法确认，说明依据，不要为了留下记录制造无关改动。";
    }
    const latest = this.verifications.at(-1);
    const lowRiskEdit = /文案|错别字|标点|提示词|注释|copy edit|typo/i.test(this.goal)
      && !/权限|存储|执行链路|接口|数据迁移|安全|permission|persistence|migration/i.test(this.goal);
    if (this.revision && latest?.status !== "failed" && (verificationProhibited(this.goal) || lowRiskEdit && !inspectionRequestsChecks(this.goal) && !latest)) return;
    if (this.toolCount > 0 && latest?.status !== "failed" && (!this.revision || latest?.status === "passed" && latest.revision === this.revision)) return;
    this.reminded = true;
    const checks = await projectChecks(this.workDir);
    return this.toolCount === 0
      ? "用户提出的是执行请求。当前还没有仓库操作证据，请使用工具实际处理，或明确说明为何无需修改/无法执行。不要仅提供建议。"
      : latest?.status === "failed"
        ? "当前验证仍有失败，请针对实际错误修复；需要复核时只运行相关检查，遵守用户限制，无法完成时说明原因。"
        : `当前改动没有最新版本的验证通过记录。按任务风险决定是否验证：简单、低风险改动可直接交付并注明未验证，不因此视为阻塞，也不要为消除未验证标记运行检查。只有用户要求或关键行为风险需要时才执行最小相关检查。${checks.length ? `确有需要时可用项目已有入口：${checks.join("；")}。` : "不要自动安装依赖。"}`;
  }
  report(forced?: DeliveryStatus): DeliveryReport {
    const latest = this.verifications.at(-1);
    let status: DeliveryStatus = "completed";
    if (forced) status = forced;
    else if (this.denied || this.actionRequested && !this.toolCount || latest?.status === "blocked") status = "blocked";
    else if (this.failedEdits.size || this.toolCount > 0 && !this.successfulTools || latest?.status === "failed") status = "failed";
    else if (this.missingEdit) status = "blocked";
    else if (this.revision && (latest?.status !== "passed" || latest.revision !== this.revision)) status = "unverified";
    const labels: Record<DeliveryStatus, string> = {
      completed: this.readOnlyInspection ? (/更改区|改动|变更|diff|changes/i.test(this.goal) ? "改动查看结束" : "只读分析结束") : "执行已结束；业务目标仍需核对实际结果",
      unverified: "已修改，但尚未取得最新改动的验证通过记录",
      failed: this.failedEdits.size ? "仍有 " + this.failedEdits.size + " 个文件编辑失败，任务未完成"
        : latest?.status === "failed" ? "验证失败，仍有未解决问题" : "执行失败，任务未完成",
      blocked: this.missingEdit && !this.denied ? "未确认所请求的文件改动，已暂停后续任务" : "执行或验证受阻，未宣称完成",
      cancelled: "任务已取消，已生效的修改保留",
      budget_exhausted: "执行预算已用尽，可核对现场后继续",
    };
    return { status, changedFiles: [...this.changedFiles], initialDirtyFiles: [...this.initialDirtyFiles], verifications: [...this.verifications], message: labels[status], successfulTools: this.successfulTools, unknownEffects: this.unknownEffects };
  }
}

export async function projectChecks(workDir: string): Promise<string[]> {
  try {
    const document: unknown = JSON.parse(await readFile(join(workDir, "package.json"), "utf8"));
    if (!document || typeof document !== "object" || !("scripts" in document) || !document.scripts || typeof document.scripts !== "object") return [];
    const scripts = document.scripts;
    return ["test", "typecheck", "build", "lint"].filter((key) => key in scripts).map((key) => `package.json scripts.${key}`);
  } catch { return []; }
}
