import { parsePlan, type PlanStep } from "../tools/update-plan.js";
import type { SessionMessage } from "./session.js";
import { continuationLimits } from "../agent/task-intent.js";

export interface SavedProgress {
  plan: PlanStep[];
  started: number;
  status: string;
  limits: string;
}

/** Only confirmed plan outcomes in the latest run are eligible. Older frames
 * may still belong to the conversation after a new task or a rewind. */
export function latestProgress(saved: readonly SessionMessage[]): SavedProgress | undefined {
  const start = saved.findLastIndex((entry) => entry.type === "run_start_v2");
  if (start < 0) return;
  let plan: PlanStep[] | undefined;
  let status = "上次运行未正常结束";
  let ended = false;
  let limits = "";
  for (let i = start; i < saved.length; i++) {
    const entry = saved[i]!;
    if (ended && entry.type === "messages_v2") return;
    if (entry.type === "run_end_v2") { ended = true; continue; }
    if (entry.type !== "run_start_v2" && entry.type !== "task_limits_v2" && entry.type !== "delivery_v2"
      && !(entry.type === "tool_outcome_v2" && entry.content.includes('"UpdatePlan"'))) continue;
    try {
      const data = JSON.parse(entry.content);
      if (entry.type === "run_start_v2" || entry.type === "task_limits_v2") {
        if (entry.type === "run_start_v2") plan = parsePlan(data.initialPlan);
        if (typeof data.limits === "string") limits = continuationLimits(limits + "\n" + data.limits);
      }
      else if (entry.type === "delivery_v2") {
        status = data.unknownEffects ? "有操作结果未知" : data.status === "completed" ? "上次执行结束"
          : data.status === "unverified" ? "改动待验证" : data.status === "cancelled" ? "上次已取消"
          : data.status === "budget_exhausted" ? "上次预算耗尽" : "上次执行受阻";
      } else if (data.name === "UpdatePlan" && data.result?.isError === false
        && (!data.result.metadata?.status || data.result.metadata.status === "completed")) {
        plan = parsePlan(data.result.metadata?.plan) ?? plan;
      }
    } catch { /* A partial journal append cannot confirm a new plan. */ }
  }
  if (!plan) return;
  const time = Date.parse(saved[start]!.timestamp);
  return { plan, started: Number.isFinite(time) ? time : 0, status, limits };
}

export function continuationPlan(text: string, plan?: PlanStep[]): PlanStep[] | undefined {
  if (!plan?.some((step) => step.status !== "completed")) return;
  return /^(?:请?继续(?:开发|执行|上次的?任务|完成)?|接着做|continue|resume)[！!。.]?$/i.test(text.trim()) ? plan : undefined;
}
