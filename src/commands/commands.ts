export type CommandType = "local" | "local_ui" | "prompt" | "skill_fork";

export interface CommandContext {
  workDir: string;
  args: string;
  permissionMode?: () => string;
  tokenCount?: () => readonly [number, number];
  toolCount?: () => number;
  memoryList?: () => string[];
  memoryClear?: () => void;
  model?: string;
}

export interface Command {
  name: string;
  aliases: string[];
  type: CommandType;
  description: string;
  duringTask?: boolean;
  argumentHint?: string;
  handler: (context: CommandContext) => string;
}

export interface ParsedCommand {
  name: string;
  args: string;
}

export type CommandActionHandler = (args: string) => void | Promise<void>;

export class CommandRegistry {
  readonly #commands = new Map<string, Command>();
  readonly #aliases = new Map<string, string>();
  readonly #actionHandlers = new Map<string, CommandActionHandler>();

  register(command: Command): void {
    const name = normalizeName(command.name);
    const aliases = command.aliases.map(normalizeName);

    validateCommandName(name, "Command name");
    for (const alias of aliases) validateCommandName(alias, "Command alias");

    if (new Set(aliases).size !== aliases.length) {
      throw new Error(`Command '${command.name}' contains duplicate aliases`);
    }
    if (aliases.includes(name)) {
      throw new Error(`Command alias '${command.name}' collides with its command name`);
    }
    if (this.#commands.has(name)) {
      throw new Error(`Command '${command.name}' is already registered`);
    }
    if (this.#aliases.has(name)) {
      throw new Error(`Command name '${command.name}' collides with an existing alias`);
    }

    for (const alias of aliases) {
      if (this.#commands.has(alias)) {
        throw new Error(`Command alias '${alias}' collides with an existing command name`);
      }
      if (this.#aliases.has(alias)) {
        throw new Error(`Command alias '${alias}' is already registered`);
      }
    }

    const registeredCommand: Command = {
      ...command,
      name,
      aliases,
    };
    this.#commands.set(name, registeredCommand);
    for (const alias of aliases) this.#aliases.set(alias, name);
  }

  hasConflict(command: Command): boolean {
    const name = normalizeName(command.name);
    const aliases = command.aliases.map(normalizeName);

    return this.#commands.has(name)
      || this.#aliases.has(name)
      || aliases.includes(name)
      || new Set(aliases).size !== aliases.length
      || aliases.some((alias) => this.#commands.has(alias) || this.#aliases.has(alias));
  }

  find(name: string): Command | undefined {
    const normalized = normalizeName(name);
    return this.#commands.get(normalized)
      ?? this.#commands.get(this.#aliases.get(normalized) ?? "");
  }

  get size(): number { return this.#commands.size; }

  listCommands(): Command[] {
    return [...this.#commands.values()]
      .sort((left, right) => left.name.localeCompare(right.name))
      .map(copyCommand);
  }

  complete(prefix: string): Command[] {
    const normalized = normalizeName(prefix);
    return this.listCommands().filter((command) =>
      command.name.startsWith(normalized)
      || command.aliases.some((alias) => alias.startsWith(normalized))
    );
  }

  registerActionHandler(action: string, handler: CommandActionHandler): void {
    const normalized = normalizeName(action);
    validateCommandName(normalized, "Command action");
    if (this.#actionHandlers.has(normalized)) {
      throw new Error(`Command action '${action}' is already registered`);
    }
    this.#actionHandlers.set(normalized, handler);
  }

  getActionHandler(action: string): CommandActionHandler | undefined {
    return this.#actionHandlers.get(normalizeName(action));
  }
}

export function registerModuleCommands(
  registry: CommandRegistry,
  commands: readonly Command[],
): string[] {
  const diagnostics: string[] = [];
  for (const command of commands) {
    if (registry.hasConflict(command)) {
      diagnostics.push(`Command /${command.name} conflicts with an existing command.`);
      continue;
    }
    try {
      registry.register(command);
    } catch (error) {
      diagnostics.push(error instanceof Error ? error.message : String(error));
    }
  }
  return diagnostics;
}

export function createDefaultRegistry(): CommandRegistry {
  const registry = new CommandRegistry();

  registry.register({
    name: "help",
    aliases: ["h", "?"],
    type: "local",
    description: "查看命令帮助，输入 /help 命令名 查看详情",
    handler: ({ args }) => {
      if (args !== "") {
        const command = registry.find(args);
        if (!command) return `未知命令 /${args}`;
        const aliases = command.aliases.length > 0
          ? `\n别名 ${command.aliases.map((alias) => `/${alias}`).join(", ")}`
          : "";
        return `/${command.name} — ${command.description}${aliases}`;
      }

      const commands = registry.listCommands().map((command) => {
        const aliases = command.aliases.length > 0
          ? `, ${command.aliases.map((alias) => `/${alias}`).join(", ")}`
          : "";
        return `  /${command.name}${aliases}\n    ${command.description}`;
      });
      return `可用命令\n\n${commands.join("\n")}`;
    },
  });
  registry.register({
    name: "clear",
    aliases: [],
    type: "local_ui",
    description: "清空当前对话视图，开始新会话",
    handler: () => "clear",
  });
  registry.register({
    name: "compact",
    aliases: ["c"],
    type: "local_ui",
    description: "压缩当前对话的上下文",
    handler: () => "compact",
  });
  registry.register({
    name: "status",
    aliases: ["s"],
    type: "local",
    description: "查看运行状态和用量",
    handler: (context) => {
      const lines = ["QiCode Status"];
      const tokens = context.tokenCount?.();
      if (context.permissionMode) lines.push(`Mode: ${context.permissionMode()}`);
      if (tokens) lines.push(`Input tokens: ${tokens[0]}`);
      if (tokens) lines.push(`Output tokens: ${tokens[1]}`);
      if (context.toolCount) lines.push(`Tools: ${context.toolCount()}`);
      if (context.memoryList) lines.push(`Memories: ${context.memoryList().length}`);
      if (context.model) lines.push(`Model: ${context.model}`);
      lines.push(`Workdir: ${context.workDir}`);
      return lines.join("\n");
    },
  });
  registry.register({
    name: "session",
    aliases: [],
    type: "local",
    description: "查看当前会话信息",
    handler: () => "Session is active. Use /resume to list past sessions.",
  });
  registry.register({
    name: "plan",
    aliases: ["p"],
    type: "local_ui",
    description: "进入只读规划模式",
    handler: () => "plan",
  });
  registry.register({
    name: "do",
    aliases: [],
    type: "local_ui",
    description: "退出规划模式，切回默认权限",
    handler: () => "do",
  });
  registry.register({
    name: "resume",
    aliases: ["r"],
    type: "local_ui",
    description: "恢复历史会话，/resume latest 继续最近一次",
    handler: () => "resume",
  });
  registry.register({
    name: "quit",
    aliases: ["exit", "q"],
    type: "local_ui",
    description: "退出 QiCode",
    handler: () => "quit",
  });
  registry.register({
    name: "memory",
    aliases: [],
    type: "local",
    description: "查看或清除长期记忆",
    handler: () => "memory",
  });
  registry.register({
    name: "permission",
    aliases: ["perm"],
    type: "local",
    description: "查看或切换权限模式，重置临时授权",
    handler: () => "permission",
  });
  registry.register({
    name: "review",
    aliases: [],
    type: "prompt",
    description: "审查未提交的代码改动",
    handler: ({ args }) => {
      const prompt = "Review the current uncommitted changes. Run `git status` and `git diff` to identify bugs, security issues, and unnecessary complexity.";
      return args === "" ? prompt : `${prompt}\n\nFocus on: ${args}`;
    },
  });
  registry.register({
    name: "rewind",
    aliases: [],
    type: "local_ui",
    description: "预览文件检查点，选择回退范围",
    handler: () => "rewind",
  });
  registry.register({
    name: "mcp",
    aliases: [],
    type: "local",
    description: "查看已连接的 MCP 服务和工具",
    handler: () => "mcp",
  });
  registry.register({
    name: "skills",
    aliases: [],
    type: "local_ui",
    description: "查看可用技能",
    handler: () => "skills",
  });

  for (const [name, description] of [
    ["model", "切换模型，运行中可预约切换"],
    ["new", "新建会话，保留原会话和草稿"],
    ["rename", "重命名当前会话，输入 /rename 标题"],
    ["settings", "调整偏好设置和按键绑定"],
    ["hotkeys", "查看当前快捷键"],
    ["tasks", "查看任务和日志，取消指定任务"],
    ["stats", "查看耗时和用量，/stats list 查看历史"],
    ["files", "搜索并引用工作区文件"],
  ] as const) registry.register({
    name, aliases: [], type: "local_ui", description, handler: () => name,
    duringTask: ["model", "tasks", "stats", "settings", "hotkeys", "files"].includes(name),
  });

  return registry;
}

/** Resolve the /skill shorthand before deciding whether to accept the draft. */
export function resolveCommand(input: string, registry: CommandRegistry) {
  let parsed = parseCommand(input);
  if (!parsed) return null;
  if (parsed.name.toLowerCase() === "skill" && parsed.args && !registry.find("skill")) {
    const [name, ...rest] = parsed.args.split(/\s+/);
    if (name) parsed = { name, args: rest.join(" ") };
  }
  return { ...parsed, command: registry.find(parsed.name) };
}

export function parseCommand(input: string): ParsedCommand | null {
  if (!input.startsWith("/")) return null;

  const trimmed = input.slice(1).trim();
  if (trimmed === "") return { name: "", args: "" };

  const firstWhitespace = trimmed.search(/\s/);
  if (firstWhitespace === -1) return { name: trimmed, args: "" };

  return {
    name: trimmed.slice(0, firstWhitespace),
    args: trimmed.slice(firstWhitespace).trim(),
  };
}

function normalizeName(name: string): string {
  return name.trim().toLowerCase();
}

function validateCommandName(name: string, label: string): void {
  if (name === "") throw new Error(`${label} must not be empty`);
  if (/\s/.test(name)) throw new Error(`${label} must not contain whitespace: '${name}'`);
}

function copyCommand(command: Command): Command {
  return { ...command, aliases: [...command.aliases] };
}
