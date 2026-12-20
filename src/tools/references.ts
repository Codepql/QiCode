import { extname } from "node:path";
import { declaration } from "./source-index.js";

/** Only a single literal identifier is allowed. Check boundaries in JS so both search backends agree. */
export function identifierPattern(name: string): RegExp | undefined {
  if (!/^[$_\p{ID_Start}][$_\p{ID_Continue}]{0,159}$/u.test(name)) return;
  const literal = name.replaceAll("$", "\\$");
  return new RegExp("(?<![$_\\p{ID_Continue}])" + literal + "(?![$_\\p{ID_Continue}])", "u");
}

const groups = ["声明", "调用", "导入", "其他"] as const;

export function formatReferences(lines: readonly string[], pattern: RegExp, truncated: boolean, budget: number): string {
  const buckets = groups.map(() => [] as string[]);
  for (const line of lines) {
    const row = /^(.+?):(\d+):(.*)$/.exec(line);
    if (!row) continue;
    const path = row[1]!, number = row[2]!, text = row[3]!;
    const trimmed = text.trimStart();
    const extension = extname(path).toLowerCase();
    if (/^(?:\/\/|\/\*|\* )/.test(trimmed) || extension.startsWith(".py") && trimmed.startsWith("#")) continue;
    const hit = pattern.exec(text);
    if (!hit) continue;
    const location = path + ":" + number;
    const after = text.slice(hit.index + hit[0].length);
    const definition = declaration(trimmed.slice(0, 1024), extension, text.length !== trimmed.length);
    const group = definition?.name === hit[0] ? 0
      : /^(?:import\b|from\s+\S+\s+import\b|use\s+|export\s*\{)/.test(trimmed) ? 2
      : /^\s*(?:\?\.)?(?:<[^(){};]+>)?\s*\(/.test(after) ? 1 : 3;
    const start = Math.max(0, hit.index - 60);
    const end = hit.index + hit[0].length + 80;
    const snippet = (start ? "…" : "") + text.slice(start, end).trim() + (text.length > end ? "…" : "");
    buckets[group]!.push(groups[group] + " " + location + "  " + snippet);
  }
  const total = buckets.reduce((sum, bucket) => sum + bucket.length, 0);
  if (!total) return truncated ? "候选行已截断，未定位到精确引用。请缩小 path 或 include。" : "未找到精确引用，请用 Grep 默认模式核对别名。";
  const heading = "引用候选（按名称匹配，需核对绑定关系）";
  const output = [heading];
  let remaining = Math.min(10000, budget) - heading.length - 90;
  // Reserve room for each category, including callers when many declarations share a name.
  let nonempty = buckets.filter((bucket) => bucket.length).length;
  for (const bucket of buckets) {
    if (!bucket.length) continue;
    let allowance = Math.floor(remaining / nonempty--);
    for (const row of bucket) {
      if (row.length + 1 > allowance) break;
      output.push(row);
      allowance -= row.length + 1;
      remaining -= row.length + 1;
    }
  }
  if (truncated || output.length - 1 < total) output.push("仅显示部分候选，请用 path 或 include 缩小范围。");
  return output.join("\n");
}
