import type { Tool, ToolResult } from "./types.js";

const labels = { pending: "待办", in_progress: "进行中", completed: "已完成", blocked: "受阻" } as const;
export interface PlanStep { step: string; status: keyof typeof labels }

export function parsePlan(input: unknown): PlanStep[] | undefined {
  if (!Array.isArray(input) || input.length < 1 || input.length > 8) return;
  const steps: PlanStep[] = [];
  for (const item of input) {
    if (!item || typeof item !== "object" || typeof item.step !== "string" || !item.step.trim()
      || item.step.length > 100 || /[\x00-\x1f\x7f-\x9f]/.test(item.step)
      || typeof item.status !== "string" || !Object.hasOwn(labels, item.status)) return;
    steps.push({ step: item.step.trim(), status: item.status });
  }
  return steps.filter((item) => item.status === "in_progress").length <= 1 ? steps : undefined;
}

export function planProgress(steps: readonly PlanStep[]): string {
  const completed = steps.filter(({ status }) => status === "completed").length;
  const active = steps.find(({ status }) => status === "in_progress") ?? steps.find(({ status }) => status === "blocked");
  const progress = "计划 " + completed + "/" + steps.length;
  return active ? progress + " · " + labels[active.status] + " " + active.step : progress;
}

export function planLines(steps: readonly PlanStep[]): string[] {
  return steps.map(({ step, status }, index) => (index + 1) + ". " + labels[status] + " " + step);
}

export class UpdatePlanTool implements Tool {
  readonly name = "UpdatePlan";
  readonly category = "read" as const;
  readonly description = "复杂任务可同步完整步骤到终端。最多一项进行中。仅记录计划，不写文件、不执行步骤。";
  schema(): Record<string, unknown> {
    return {
      name: this.name, description: this.description,
      input_schema: {
        type: "object", required: ["steps"], additionalProperties: false,
        properties: {
          steps: {
            type: "array", minItems: 1, maxItems: 8,
            items: {
              type: "object", required: ["step", "status"], additionalProperties: false,
              properties: {
                step: { type: "string", minLength: 1, maxLength: 100 },
                status: { type: "string", enum: Object.keys(labels) },
              },
            },
          },
        },
      },
    };
  }

  async execute(args: Record<string, unknown>): Promise<ToolResult> {
    const plan = parsePlan(args.steps);
    if (!plan) return { isError: true, output: "请提供 1–8 个单行步骤，每项最多 100 字，同时最多一项进行中。" };
    return { isError: false, output: planProgress(plan), metadata: { plan } };
  }
}
