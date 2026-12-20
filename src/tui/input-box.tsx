import { Box, Text, measureElement, useBoxMetrics, useCursor, usePaste, useWindowSize, type DOMElement } from "ink";
import { useEffect, useMemo, useRef, useState } from "react";
import type { Command } from "../commands/commands.js";
import type { CommandUsageTracker } from "../commands/usage-tracker.js";
import type { PermissionMode } from "../permissions/checker.js";
import { emptyEditor, erase, horizontal, insertText, lineEdge, projectEditor, replaceRange, vertical, type EditorState } from "./editor-state.js";
import { useRoutedInput } from "./input-router.js";
import { cellWidth, truncateCells, wrapRows } from "./text-layout.js";
import { divider, theme } from "./theme.js";

export interface InputBoxProps {
  disabled?: boolean;
  busy?: boolean;
  highContrast?: boolean;
  columns?: number;
  maxRows?: number;
  maxSuggestions?: number;
  historyKey?: string;
  compact?: boolean;
  permMode?: PermissionMode;
  commands?: readonly Command[];
  usageTracker?: CommandUsageTracker;
  /** Return false or an inline error message to keep the draft editable. */
  onSubmit(value: string, options?: { literal: boolean }): void | boolean | string;
  onDequeue?(restore: (text: string) => boolean): void;
  onQueueNext?(value: string, options: { literal: boolean }): boolean;
  onDequeueNext?(restore: (text: string) => boolean): void;
  onDraftChange?(value: string): void;
  restoredDraft?: { id: number; value: string };
  onFileSearch?(query: string, range: { start: number; end: number }): void;
}

export function InputBox({ disabled = false, busy = false, highContrast = false, columns, maxRows = 8, maxSuggestions = 8, historyKey = "", compact = false, commands = [], usageTracker, onSubmit, onDequeue, onQueueNext, onDequeueNext, onDraftChange, restoredDraft, onFileSearch }: InputBoxProps) {
  const window = useWindowSize();
  const width = Math.max(1, (columns ?? window.columns ?? 80) - 3);
  const [editor, setEditor] = useState(emptyEditor);
  const state = useRef(editor);
  const [dropdownIndex, setDropdownIndex] = useState(0);
  const selectedIndex = useRef(0);
  const [dismissed, setDismissed] = useState(false);
  const dismissedRef = useRef(false);
  const [pasteMode, setPasteMode] = useState(false);
  const pasteModeRef = useRef(false);
  const [notice, setNotice] = useState("");
  const history = useRef<Pick<EditorState, "value" | "literal">[]>([]);
  const historyIndex = useRef(-1);
  const draft = useRef(emptyEditor());
  const inputRef = useRef<DOMElement>(null);
  const metrics = useBoxMetrics(inputRef);
  const [origin, setOrigin] = useState({ x: 0, y: 0 });
  const { setCursorPosition } = useCursor();

  useEffect(() => { history.current = []; historyIndex.current = -1; }, [historyKey]);
  function update(next: EditorState): void {
    // A cursor reached through line/word navigation must never stay hidden
    // inside a folded paste. Reveal that range before the next edit.
    next = { ...next, pastes: next.pastes.map((part) => part.collapsed && next.cursor > part.start && next.cursor < part.end ? { ...part, collapsed: false } : part) };
    if (state.current.value !== next.value) setNotice("");
    state.current = next; setEditor(next); onDraftChange?.(next.value);
  }
  useEffect(() => {
    if (restoredDraft) update({ ...emptyEditor(), value: restoredDraft.value, cursor: restoredDraft.value.length });
  }, [restoredDraft?.id]);
  function dismiss(value: boolean): void { dismissedRef.current = value; setDismissed(value); }
  function manualPaste(value: boolean): void { pasteModeRef.current = value; setPasteMode(value); }
  function resetCandidates(): void { selectedIndex.current = 0; setDropdownIndex(0); dismiss(false); }
  function insert(text: string, pasted = false): boolean {
    const next = insertText(state.current, text, pasted);
    if (!next) { setNotice("输入超过 1 MiB，本次插入已拒绝，原草稿保留"); return false; }
    update(next); resetCandidates();
    return true;
  }

  const query = commandQuery(editor, disabled || pasteMode || dismissed);
  const candidates = useMemo(() => completions(query, commands, busy, usageTracker), [commands, query, busy, usageTracker]);
  const showDropdown = query !== null;
  const projected = projectEditor(editor);
  const display = projected.value.slice(0, projected.cursor) + (projected.value[projected.cursor] === "\n" ? " " : "")
    + projected.value.slice(projected.cursor) + (projected.cursor === projected.value.length ? " " : "");
  const rows = wrapRows(display, width);
  const cursorRow = Math.max(0, rows.findIndex((row, index) => projected.cursor >= row.start && (projected.cursor < row.end || index === rows.length - 1)));
  const visibleHeight = Math.max(1, Math.min(showDropdown ? 1 : maxRows, rows.length));
  const top = Math.max(0, cursorRow - visibleHeight + 1);
  const shown = rows.slice(top, top + visibleHeight);
  const cursorColumn = cellWidth(wrapRows(projected.value.slice(rows[cursorRow]!.start, projected.cursor), width)[0]?.text ?? "");

  // Menus and queue rows move the editor without changing its parent-relative metrics.
  useEffect(() => {
    if (!inputRef.current) return;
    const { x, y } = measureElement(inputRef.current);
    if (x !== origin.x || y !== origin.y) setOrigin({ x, y });
  });
  // Ink commits this ref in useInsertionEffect; set it during render rather than
  // in a later layout effect (which would leave the IME one keystroke behind).
  setCursorPosition(disabled || !metrics.hasMeasured ? undefined : {
    x: origin.x + 2 + Math.min(width - 1, cursorColumn), y: origin.y + cursorRow - top,
  });

  // Keep the paste channel mounted even while disabled, so pasted bytes cannot
  // fall through to approval shortcuts or the application's global shortcuts.
  usePaste((text) => { if (!disabled) insert(text, true); });

  function accept(send: (value: string, options: { literal: boolean }) => void | boolean | string): void {
    const current = state.current;
    if (!current.value.trim()) return;
    const result = send(current.value, { literal: current.literal });
    if (result === false) return;
    if (typeof result === "string") { dismiss(true); setNotice(result); return; }
    const last = history.current.at(-1);
    if (last?.value !== current.value || last.literal !== current.literal) {
      history.current = [...history.current, { value: current.value, literal: current.literal }].slice(-100);
    }
    historyIndex.current = -1; update(emptyEditor()); resetCandidates();
  }

  useRoutedInput(20, (input, key) => {
    if (disabled || key.wheel !== undefined) return false;
    // Input packets can arrive before React commits the previous event.
    const currentQuery = commandQuery(state.current, pasteModeRef.current || dismissedRef.current);
    const currentDropdown = currentQuery !== null;
    const currentCandidates = currentQuery === query ? candidates : completions(currentQuery, commands, busy, usageTracker);
    if (key.ctrl && (input === "c" || input === "t") || key.tab && key.shift) return false;
    if (key.meta && input === "q" && onDequeue) { onDequeue((text) => insert(text, true)); return true; }
    if (key.meta && input === "j" && onQueueNext) { accept(onQueueNext); return true; }
    if (key.meta && input === "u" && onDequeueNext) { onDequeueNext((text) => insert(text, true)); return true; }
    if ((key.ctrl || key.meta) && input === "v") { manualPaste(!pasteModeRef.current); dismiss(true); return true; }
    if (key.ctrl && input === "o") {
      const collapse = state.current.pastes.some((part) => !part.collapsed);
      const inside = state.current.pastes.find((part) => state.current.cursor > part.start && state.current.cursor < part.end);
      update({ ...state.current, cursor: collapse && inside ? inside.end : state.current.cursor, pastes: state.current.pastes.map((part) => ({ ...part, collapsed: collapse })) }); return true;
    }
    if (key.escape) {
      if (currentDropdown) { dismiss(true); return true; }
      if (pasteModeRef.current) { manualPaste(false); return true; }
      if (notice) { setNotice(""); return true; }
      return false;
    }
    if (key.pageUp || key.pageDown || key.ctrl && (key.home || key.end)) { if (!currentDropdown) return false; }
    if (currentDropdown && currentCandidates.length && (key.upArrow || key.downArrow || key.pageUp || key.pageDown)) {
      const step = key.pageUp || key.pageDown ? Math.max(1, maxSuggestions) : 1;
      const size = currentCandidates.length;
      const delta = key.upArrow || key.pageUp ? -step : step;
      selectedIndex.current = ((selectedIndex.current + delta) % size + size) % size;
      setDropdownIndex(selectedIndex.current); return true;
    }
    if (input === "\n" || key.ctrl && input === "j" || key.return && (key.shift || key.meta)) { insert("\n", pasteModeRef.current); return true; }
    if (key.return && pasteModeRef.current) { insert("\n", true); return true; }
    if (key.return || key.tab) {
      const mention = /(?:^|\s)@(?:"([^"]*)|([^\s"]*))$/.exec(state.current.value.slice(0, state.current.cursor));
      if (key.tab && mention && onFileSearch) { onFileSearch(mention[1] ?? mention[2] ?? "", { start: mention.index + mention[0].indexOf("@"), end: state.current.cursor }); return true; }
      const selected = currentCandidates[Math.min(selectedIndex.current, currentCandidates.length - 1)];
      if (currentDropdown && selected && (key.tab || currentQuery !== selected.name && !selected.aliases.includes(currentQuery))) {
        update({ ...emptyEditor(), value: `/${selected.name} `, cursor: selected.name.length + 2 }); resetCandidates(); return true;
      }
      if (key.tab) return true;
      accept(onSubmit);
      return true;
    }
    if (key.leftArrow || key.rightArrow) { update(horizontal(state.current, key.leftArrow ? -1 : 1, key.ctrl || key.meta)); return true; }
    if (key.home || key.end || key.ctrl && (input === "a" || input === "e")) { update(lineEdge(state.current, key.end || input === "e")); return true; }
    if (key.upArrow || key.downArrow) {
      const current = state.current;
      const projected = projectEditor(current);
      const visualRows = wrapRows(projected.value, width);
      const visualIndex = visualRows.findIndex((row, index) => projected.cursor >= row.start && (projected.cursor < row.end || index === visualRows.length - 1 || projected.value[row.end] === "\n" && projected.cursor === row.end));
      const atBoundary = key.upArrow ? visualIndex === 0 : visualIndex === visualRows.length - 1;
      if (atBoundary && history.current.length) {
        if (historyIndex.current < 0) {
          if (key.downArrow) return true;
          draft.current = current; historyIndex.current = history.current.length;
        }
        historyIndex.current = Math.max(0, Math.min(history.current.length, historyIndex.current + (key.upArrow ? -1 : 1)));
        const entry = history.current[historyIndex.current];
        if (!entry) { update(draft.current); historyIndex.current = -1; resetCandidates(); }
        else {
          dismiss(true); // Keep ↑/↓ in history navigation until the recalled input is edited.
          update({ ...emptyEditor(), ...entry, cursor: entry.value.length });
        }
      } else update(vertical(current, key.upArrow ? -1 : 1, width));
      return true;
    }
    if (key.backspace || key.delete || key.ctrl && input === "w") {
      update(erase(state.current, key.delete ? 1 : -1, key.ctrl || key.meta)); resetCandidates(); return true;
    }
    if (key.ctrl && (input === "u" || input === "k")) {
      const current = state.current;
      const edge = lineEdge(current, input === "k").cursor;
      update(replaceRange(current, Math.min(edge, current.cursor), Math.max(edge, current.cursor), "")); resetCandidates(); return true;
    }
    if (!key.ctrl && !key.meta && input) { insert(input, pasteModeRef.current || input.includes("\n") || input.includes("\r")); return true; }
    return false;
  });

  const count = Math.max(1, maxSuggestions);
  const selected = Math.min(dropdownIndex, candidates.length - 1);
  const first = Math.max(0, Math.min(candidates.length - count, selected - count + 1));
  const placeholder = pasteMode ? "粘贴或输入多行正文"
    : !busy ? "描述任务，或用 / 搜索命令（支持中文）"
    : compact ? "Enter 补充当前任务 · Alt+J 排队" : "补充要求，或安排下一个任务";
  return (
    <Box flexDirection="column" width={Math.max(3, (columns ?? window.columns ?? 80) - 1)} flexShrink={0}>
      {!compact && !disabled && (columns ?? window.columns ?? 80) >= 40 && <Text color={theme.muted} dimColor={!highContrast} wrap="truncate-end">{divider(columns ?? window.columns ?? 80)}</Text>}
      <Box ref={inputRef} flexDirection="column">
        {shown.map((row, index) => <Text key={index} wrap="truncate-end"><Text bold color={disabled ? theme.muted : theme.accent}>{index === 0 ? "> " : "· "}</Text>{!editor.value && !disabled ? <Text dimColor={!highContrast}>{placeholder}</Text> : row.text}</Text>)}
      </Box>
      {disabled && !compact && <Text dimColor wrap="truncate-end">等待执行结束… Esc 取消</Text>}
      {pasteMode && !disabled && !notice && <Text color="yellow" wrap="truncate-end">粘贴模式 · Enter 换行 · Alt+V 结束</Text>}
      {notice && !disabled && <Text color="yellow" wrap="truncate-end">{notice}</Text>}
      {editor.pastes.length > 0 && !compact && !pasteMode && !notice && <Text dimColor={!highContrast} wrap="truncate-end">Ctrl+O 展开/折叠粘贴 · 边界处退格移除</Text>}
      {showDropdown && <Box flexDirection="column">
        {candidates.length === 0 ? <Text dimColor={!highContrast} wrap="truncate-end">{busy ? "运行中没有匹配的可用命令" : "没有匹配的命令，试试 /帮助"}</Text> : candidates.slice(first, first + count).map((command, index) =>
          <Text key={command.name} {...(first + index === selected ? { color: theme.accent } : {})} inverse={first + index === selected} wrap="truncate-end">{truncateCells(`${first + index === selected ? "› " : "  "}/${command.name}  ${command.description}`, width + 2)}</Text>)}
        {candidates.length > 0 && <Text dimColor={!highContrast} wrap="truncate-end">{selected + 1}/{candidates.length} · ↑↓ 选择 · Tab 补全 · Esc 收起</Text>}
      </Box>}
    </Box>
  );
}

function commandQuery(editor: EditorState, hidden: boolean): string | null {
  if (hidden || editor.literal || !editor.value.startsWith("/") || /\s/.test(editor.value)) return null;
  return editor.value.slice(1).toLowerCase();
}

const commonCommands = ["resume", "model", "files", "tasks", "settings", "help"];

function completions(query: string | null, commands: readonly Command[], busy: boolean, tracker?: CommandUsageTracker): Command[] {
  if (query === null) return [];
  // Never replace a fully typed, unavailable command (or alias) with a fuzzy match.
  if (busy && query && commands.some((command) => !command.duringTask && (command.name === query || command.aliases.includes(query)))) return [];
  const recent = tracker?.getRecentlyUsed(5) ?? [];
  const priority = query ? recent : [...recent, ...commonCommands];
  const rank = (name: string) => priority.includes(name) ? priority.indexOf(name) : priority.length;
  return commands.filter((command) => !busy || command.duringTask)
    .map((command) => ({ command, score: completionScore(query, command) })).filter(({ score }) => score >= 0)
    .sort((a, b) => b.score - a.score || rank(a.command.name) - rank(b.command.name)
      || a.command.name.localeCompare(b.command.name)).map(({ command }) => command);
}

function completionScore(query: string, command: Command): number {
  if (query === "") return 0;
  if (command.name === query) return 5;
  if (command.aliases.includes(query)) return 4;
  if (command.name.startsWith(query)) return 3;
  if (command.aliases.some((name) => name.startsWith(query))) return 2;
  let offset = 0;
  for (const char of query) {
    const index = command.name.toLowerCase().indexOf(char, offset);
    if (index < 0) return command.description.toLowerCase().includes(query) ? 0 : -1;
    offset = index + 1;
  }
  return 1;
}
