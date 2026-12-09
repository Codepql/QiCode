import type { Decision, PermissionMode } from "./checker.js";

/** Only the interactive main conversation owns this grant. Recheck policy on every call. */
export class SessionApprovals {
  private edits = false;
  private readonly checks = new Set<string>();

  scope(name: string, args: Record<string, unknown>, decision: Decision): "edits" | "check" | undefined {
    if (decision.effect !== "ask" || !["Mode: default", "Mode: acceptEdits"].includes(decision.reason)) return;
    if (name === "EditFile" || name === "WriteFile") return "edits";
    if (name === "Bash" && typeof args.command === "string"
        && /^(?:npm|pnpm) (?:run )?(?:test|typecheck|lint|build)$/.test(args.command)) return "check";
  }

  allows(name: string, args: Record<string, unknown>, decision: Decision): boolean {
    const scope = this.scope(name, args, decision);
    return scope === "edits" ? this.edits : scope === "check" && this.checks.has(String(args.command));
  }

  grant(name: string, args: Record<string, unknown>, decision: Decision): void {
    const scope = this.scope(name, args, decision);
    if (scope === "edits") this.edits = true;
    if (scope === "check") this.checks.add(String(args.command));
  }

  clear(): void {
    this.edits = false;
    this.checks.clear();
  }
}

/** Explicit task approval covers known local coding tools, never an explicit ask/deny rule. */
export function taskApprovalEligible(toolName: string, args: Record<string, unknown>, mode: PermissionMode, decision: Decision): boolean {
  if (mode === "plan" || decision.effect === "deny" || decision.reason.startsWith("Permission rule:") || decision.reason.includes("结果未知")) return false;
  if (toolName === "EditFile" || toolName === "WriteFile") return true;
  if (toolName !== "Bash" || typeof args.command !== "string") return false;
  // These recognized operations keep their separate approval. This is not a full shell sandbox.
  return !/\bgit\b[^\r\n]*\bpush\b|\b(?:npm|pnpm|yarn|bun)(?:\.cmd)?\b[^\r\n]*\b(?:publish|deploy|install|add)\b|(?:^|[\s;&|])(?:rm|rmdir|del|erase|Remove-Item|ssh|scp|sftp|curl|wget)(?:\s|$)/i.test(args.command);
}
