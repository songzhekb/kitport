// 修改带注释的 JSON（Zed、VS Code 的设置文件）里的一项，其他文字、注释、缩进、换行符原样保留。
import { isDeepStrictEqual } from "node:util";
import { isObject, parseJsonc } from "./settings.ts";

interface Token {
  start: number;
  end: number;
  text: string;
}

const TOKEN = /"(?:\\.|[^"\\])*"|\/\/[^\r\n]*|\/\*[\s\S]*?\*\/|[{}[\]:,]|[^\s{}[\]:,"/]+/g;

/** 从 i 开始的值的最后一个词的位置 */
function lastOf(tokens: Token[], i: number): number {
  let depth = 0;
  for (; ; i++) {
    const t = tokens[i]!.text;
    if (t === "{" || t === "[") depth++;
    if (t === "}" || t === "]") depth--;
    if (depth === 0) return i;
  }
}

/**
 * 设置 path（逐层的名称）的值。没有的项加在所在对象末尾，外层不存在或不是对象时一并创建；
 * 重复的名称改最后一个，因为生效的是它。值没有变化时原样返回；格式有误时抛异常。
 */
export function setJsonc(text: string, path: string[], value: unknown): string {
  if (!isObject(parseJsonc(text))) throw new Error("最外层不是对象");
  const eol = /\r\n|\n|\r/.exec(text)?.[0] ?? "\n";
  const all: Token[] = [...text.matchAll(TOKEN)].map((m) => ({ start: m.index, end: m.index + m[0].length, text: m[0] }));
  const tokens = all.filter((t) => !t.text.startsWith("/"));
  if (tokens.length === 0) {
    const head = all.length > 0 ? text.trimEnd() + eol : text.startsWith("\uFEFF") ? "\uFEFF" : "";
    return setJsonc(`${head}{}${eol}`, path, value);
  }

  const beforeOnLine = (pos: number) => text.slice(0, pos).replace(/^\uFEFF/, "").split(/[\r\n]/).at(-1)!;
  const lineIndent = (pos: number) => /^[ \t]*/.exec(beforeOnLine(pos))![0];
  /** 不在行首时返回 undefined，这时新内容也写在同一行 */
  const ownIndent = (pos: number) => (beforeOnLine(pos).trim() === "" ? lineIndent(pos) : undefined);
  const unit = ownIndent(tokens[1]!.start) || "  ";
  const render = (v: unknown, indent: string | undefined) =>
    indent === undefined ? JSON.stringify(v) : JSON.stringify(v, null, unit).replaceAll("\n", eol + indent);

  let open = 0;
  for (const [depth, name] of path.entries()) {
    const close = lastOf(tokens, open);
    let last: { key: Token; from: number; to: number } | undefined;
    let found: typeof last;
    for (let i = open + 1; i < close; i++) {
      if (tokens[i]!.text === ",") continue;
      last = { key: tokens[i]!, from: i + 2, to: lastOf(tokens, i + 2) };
      if (JSON.parse(last.key.text) === name) found = last;
      i = last.to;
    }
    if (found && depth < path.length - 1 && tokens[found.from]!.text === "{") {
      open = found.from;
      continue;
    }

    const inner = path.slice(depth + 1).reduceRight<unknown>((v, k) => ({ [k]: v }), value);
    if (found) {
      const start = tokens[found.from]!.start;
      const end = tokens[found.to]!.end;
      if (isDeepStrictEqual(parseJsonc(text.slice(start, end)), inner)) return text;
      return text.slice(0, start) + render(inner, ownIndent(found.key.start)) + text.slice(end);
    }

    const entry = (indent: string | undefined) => `${JSON.stringify(name)}: ${render(inner, indent)}`;
    const closeStart = tokens[close]!.start;
    // 对象里最后一个词（含注释）的末尾：加在这里，行尾注释仍然跟着原来的那一项
    const tail = all.findLast((t) => t.end <= closeStart)!.end;
    const comma = tokens[close - 1]!.text === ",";
    if (!last) {
      const at = tokens[open]!.end;
      // 「{,}」也能解析，加在逗号前面才有效
      if (comma) return text.slice(0, at) + entry(undefined) + text.slice(at);
      const outer = lineIndent(at);
      const rest = text.slice(tail, closeStart);
      return text.slice(0, tail) + eol + outer + unit + entry(outer + unit) + (/[\r\n]/.test(rest) ? rest : eol + outer) + text.slice(closeStart);
    }
    const indent = ownIndent(last.key.start);
    if (indent === undefined) {
      const at = tokens[comma ? close - 1 : last.to]!.end;
      return `${text.slice(0, at)}${comma ? "" : ","} ${entry(indent)}${comma ? "," : ""}${text.slice(at)}`;
    }
    const end = tokens[last.to]!.end;
    return `${text.slice(0, end)}${comma ? "" : ","}${text.slice(end, tail)}${eol}${indent}${entry(indent)}${comma ? "," : ""}${text.slice(tail)}`;
  }
  return text;
}

/** 删掉 path 这一项，其他文字和注释保留；没有这一项、或删掉后内容不对（如有重复的名称）时原样返回 */
export function removeJsonc(text: string, path: string[]): string {
  const root = parseJsonc(text);
  if (!isObject(root)) return text;
  const expected = structuredClone(root);
  let holder: Record<string, unknown> = expected;
  for (const name of path.slice(0, -1)) {
    const next = Object.hasOwn(holder, name) ? holder[name] : undefined;
    if (!isObject(next)) return text;
    holder = next;
  }
  if (!Object.hasOwn(holder, path.at(-1)!)) return text;
  delete holder[path.at(-1)!];

  const tokens: Token[] = [...text.matchAll(TOKEN)].map((m) => ({ start: m.index, end: m.index + m[0].length, text: m[0] })).filter((t) => !t.text.startsWith("/"));
  let open = 0;
  for (const [depth, name] of path.entries()) {
    const close = lastOf(tokens, open);
    let found: { key: number; to: number } | undefined;
    for (let i = open + 1; i < close; i++) {
      if (tokens[i]!.text === ",") continue;
      const to = lastOf(tokens, i + 2);
      if (JSON.parse(tokens[i]!.text) === name) found = { key: i, to };
      i = to;
    }
    if (!found) return text;
    if (depth < path.length - 1) {
      open = found.key + 2;
      continue;
    }
    const after = tokens[found.to + 1]!;
    const before = tokens[found.key - 1]!;
    let start = tokens[found.key]!.start;
    let end = tokens[found.to]!.end;
    if (after.text === ",") end = after.end;
    // 自己占一行、后面也没有注释：连这一行一起删
    const line = /(?:\r\n|\n|\r)[ \t]*$/.exec(text.slice(0, start));
    if (line && /^[ \t]*(?:\r|\n|$)/.test(text.slice(end))) start = line.index;
    let result = text.slice(0, start) + text.slice(end);
    // 是最后一项：前面那一项的逗号也不要了
    if (after.text !== "," && before.text === ",") result = result.slice(0, before.start) + result.slice(before.end);
    try {
      return isDeepStrictEqual(parseJsonc(result), expected) ? result : text;
    } catch {
      return text;
    }
  }
  return text;
}
