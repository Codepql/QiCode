import { Text } from "ink";
import { useEffect, useState } from "react";
import type { ActiveTool } from "./chat-layout.js";
import { cellWidth, truncateCells } from "./text-layout.js";
import { theme } from "./theme.js";
import { planProgress, type PlanStep } from "../tools/update-plan.js";

const FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

const phaseLabels = {
  waiting: "等待模型",
  thinking: "模型思考中",
  streaming: "接收回复",
  processing: "整理结果",
  compacting: "压缩上下文",
  fork: "运行独立技能",
  retrying: "重试模型请求",
};
export type ActivityPhase = keyof typeof phaseLabels;

export function activityLabel(phase: ActivityPhase, tools: readonly ActiveTool[], iteration?: number, plan?: readonly PlanStep[], columns = 80): string {
  const running = tools.filter((tool) => tool.running);
  const tool = running[0] ?? tools[0];
  const action = tool
    ? `${running.length ? "执行" : "准备"} ${truncateCells(tool.toolName, 20)}${running.length > 1 ? ` 等 ${running.length} 项` : ""}`
    : phaseLabels[phase];
  const label = iteration === undefined ? action : `${action} · 第 ${iteration} 轮`;
  if (!plan?.length) return label;
  const available = columns - cellWidth(label) - 19;
  if (available < 10) return label;
  return `${label} · ${truncateCells(planProgress(plan), available)}`;
}

export interface ActivityProps {
  active: boolean;
  label?: string;
  startedAt?: number;
  highContrast?: boolean;
}

export function Activity({ active, label = "等待模型", startedAt = Date.now(), highContrast = false }: ActivityProps) {
  const [tick, setTick] = useState(0);

  useEffect(() => {
    if (!active) return undefined;
    const timer = setInterval(() => setTick((value) => value + 1), 120);
    return () => clearInterval(timer);
  }, [active]);

  if (!active) return null;
  const elapsed = Math.max(0, (Date.now() - startedAt) / 1000).toFixed(1);
  return <Text wrap="truncate-end"><Text color={theme.accent}>{FRAMES[tick % FRAMES.length]} {label}</Text><Text dimColor={!highContrast}> · {elapsed}s</Text></Text>;
}
