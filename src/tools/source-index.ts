import { extname } from "node:path";

interface Declaration { kind: string; name: string; line: number }
interface SourceIndex { entries: Declaration[]; truncated: boolean }

// Keyed by the exact split snapshot, so cache eviction or file replacement drops its index.
const indexes = new WeakMap<readonly string[], SourceIndex>();
const namePattern = /^[$_#\p{ID_Start}][$_\p{ID_Continue}]*/u;
const control = new Set(["if", "while", "for", "switch", "catch", "with", "return", "throw", "new", "super", "import"]);

export function declaration(text: string, extension: string, indented: boolean): Omit<Declaration, "line"> | undefined {
  let match: RegExpExecArray | null;
  if (extension === ".py" || extension === ".pyi") {
    match = /^(?:async\s+)?(class|def)\s+/.exec(text);
  } else if (extension === ".go") {
    match = /^(func|type|const|var)\s+(?:\([^)]*\)\s*)?/.exec(text);
  } else if (extension === ".rs") {
    match = /^(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?(fn|struct|enum|trait|type|mod|const|static)\s+/.exec(text);
  } else {
    const original = text;
    text = text.replace(/^(?:(?:export|default|declare|abstract|public|protected|private|static|override|async|readonly|accessor)\s+)+/, "");
    // A page of local temporaries obscures the methods users are trying to locate.
    if (indented && /^(?:const|let|var)\s/.test(text)) {
      const value = text.slice(text.indexOf("=") + 1).trimStart();
      if (!/^(?:async\s+)?(?:function\b|(?:\([^)]*\)|[$\w]+)\s*(?::[^=]+)?=>)/.test(value)) return;
    }
    if (/^type\s/.test(text) && !text.includes("=")) return;
    match = /^(class|interface|enum|type|namespace|const|let|var|function)\b\s*\*?\s*/.exec(text);
    if (!match) {
      const method = /^(?:(?:get|set)\s+)?\*?\s*([$_#\p{ID_Start}][$_\p{ID_Continue}]*)\s*(?:<[^(){};]+>)?\s*\(/u.exec(text);
      if (!method || control.has(method[1]!)) return;
      const tail = text.slice(method[0].length).trim();
      // A bare "name(" is also the start of a multiline call. Require evidence of a method.
      if (!tail && original === text && !text.startsWith("*") && method[1] !== "constructor") return;
      if (tail && !/\)\s*(?:\{|:)/.test(tail)) return;
      return { kind: "method", name: method[1]! };
    }
  }
  if (!match) return;
  const name = namePattern.exec(text.slice(match[0].length))?.[0];
  return name ? { kind: match[1]!, name } : undefined;
}

function indexFile(lines: readonly string[], extension: string): SourceIndex {
  const existing = indexes.get(lines);
  if (existing) return existing;
  const entries: Declaration[] = [];
  const python = extension === ".py" || extension === ".pyi";
  let endComment = "";
  let truncated = false;
  for (let i = 0; i < lines.length; i++) {
    const text = lines[i]!.trimStart();
    if (!text) continue;
    if (endComment) {
      if (text.includes(endComment)) endComment = "";
      continue;
    }
    const marker = python ? /^(?:"""|''')/.exec(text)?.[0] : text.startsWith("/*") ? "*/" : undefined;
    if (marker) {
      if (!text.includes(marker, python ? 3 : 2)) endComment = marker;
      continue;
    }
    const item = declaration(text.slice(0, 1024), extension, text.length !== lines[i]!.length);
    if (!item) continue;
    if (entries.length >= 2048) { truncated = true; break; }
    entries.push({ ...item, line: i + 1 });
  }
  const index = { entries, truncated };
  indexes.set(lines, index);
  return index;
}

type Location = { offset: number } | { notice: string };

/** A best-effort declaration index, never a claim about the full syntax tree or method extent. */
export function locateDeclaration(path: string, lines: readonly string[], symbol: string, offset: number, limit: number, pageChars: number): Location {
  const extension = extname(path).toLowerCase();
  if (!/^\.(?:[cm]?[jt]sx?|pyi?|go|rs)$/.test(extension)) {
    return { notice: "此文件类型没有声明索引。请用 Grep 搜索或按行读取。" };
  }
  const { entries, truncated } = indexFile(lines, extension);
  const outline = symbol === "*";
  const matches = entries.filter((entry) => entry.line > offset && (outline || entry.name === symbol));
  if (!outline && matches.length === 1 && !truncated) return { offset: matches[0]!.line - 1 };
  if (!matches.length) return { notice: "索引未定位到声明。请用 Grep 核对名称、别名或多行声明。" };
  const header = outline ? "声明索引（候选行，按 offset 读源码时去掉 symbol）" : "无法唯一定位声明。请选择位置，去掉 symbol 后按 offset 读取。";
  const rows = [header];
  let size = header.length;
  let lastLine = offset;
  const maxRows = outline ? Math.min(80, Math.max(1, limit)) : 12;
  for (const match of matches) {
    const row = match.line + "\t" + match.kind + " " + match.name.slice(0, 120) + "  offset=" + (match.line - 1);
    if (rows.length > 1 && (rows.length > maxRows || size + row.length + 100 > pageChars)) break;
    rows.push(row);
    size += row.length + 1;
    lastLine = match.line;
  }
  if (rows.length - 1 < matches.length) rows.push("继续查看候选位置请用 offset=" + lastLine);
  if (truncated) rows.push("仅索引前 2048 个声明，请用 Grep 核对剩余位置。");
  return { notice: rows.join("\n") };
}
