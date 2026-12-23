// 读写 INI 设置文件（Snipaste 等 Qt 软件用的格式）：内容是「分组 → 名称 → 值」，值按文件里的写法原样保留。

export type Ini = Record<string, Record<string, string>>;

/** 不在任何分组下面的，Qt 算在 General 里 */
const DEFAULT_GROUP = "General";

/** 能不能安全地写成一行：有换行、引号不成对或以 \\ 结尾时，后面几行会被当成同一项 */
export function isIniValue(value: unknown): value is string {
  if (typeof value !== "string" || /[\x00-\x08\x0a-\x1f\x7f]/.test(value)) return false;
  let quoted = false;
  for (let i = 0; i < value.length; i++) {
    if (value[i] === "\\" && ++i === value.length) return false;
    else if (value[i] === '"') quoted = !quoted;
  }
  return !quoted;
}

interface Line {
  text: string;
  /** 换行符，最后一行可能没有 */
  eol: string;
  group: string;
  isHeader: boolean;
  key?: string;
  value?: string;
}

/** 看不懂时抛异常，不带原文：里面可能有用户的内容 */
function linesOf(text: string): Line[] {
  let group = DEFAULT_GROUP;
  return [...text.replace(/^\uFEFF/, "").matchAll(/([^\r\n]*)(\r\n|\n|\r|$)/g)].flatMap(([all, line = "", eol = ""]): Line[] => {
    if (all === "") return [];
    const trimmed = line.trim();
    const header = /^\[([^\]]*)\]$/.exec(trimmed);
    if (header) group = header[1]!;
    if (header || trimmed === "" || /^[;#]/.test(trimmed)) return [{ text: line, eol, group, isHeader: header !== null }];
    const at = line.indexOf("=");
    const value = line.slice(at + 1).trim();
    if (at < 1 || !isIniValue(value)) throw new Error("格式有误");
    return [{ text: line, eol, group, isHeader: false, key: line.slice(0, at).trim(), value }];
  });
}

export function parseIni(text: string): Ini {
  const result: Ini = {};
  for (const { group, key, value } of linesOf(text)) {
    if (key === undefined) continue;
    if (!Object.hasOwn(result, group)) Object.defineProperty(result, group, { value: {}, enumerable: true, writable: true, configurable: true });
    // 重复的以最后一个为准
    Object.defineProperty(result[group]!, key, { value: value!, enumerable: true, writable: true, configurable: true });
  }
  return result;
}

const join = (text: string, lines: Line[]) => (text.startsWith("\uFEFF") ? "\uFEFF" : "") + lines.map((l) => l.text + l.eol).join("");

/** 设置一项，其他行原样保留；没有的项加在分组末尾，没有分组时新建。值没有变化时原样返回 */
export function setIni(text: string, group: string, key: string, value: string): string {
  if (!isIniValue(value)) throw new Error("值不能写成一行");
  const lines = linesOf(text);
  const eol = lines.find((l) => l.eol)?.eol ?? "\n";
  const line: Line = { text: `${key}=${value}`, eol, group, isHeader: false };
  const found = lines.findLastIndex((l) => l.group === group && l.key === key);
  if (found >= 0) {
    if (lines[found]!.value === value) return text;
    lines[found] = { ...line, eol: lines[found]!.eol };
    return join(text, lines);
  }
  // 加在这一组最后一项（没有时是标题）后面，不隔着空行
  const last = lines.findLastIndex((l) => l.group === group && (l.isHeader || l.key !== undefined));
  if (last >= 0) {
    lines[last]!.eol ||= eol;
    lines.splice(last + 1, 0, line);
    return join(text, lines);
  }
  const end = lines.at(-1);
  if (end) end.eol ||= eol;
  const gap: Line[] = end && end.text.trim() !== "" ? [{ text: "", eol, group, isHeader: false }] : [];
  return join(text, [...lines, ...gap, { text: `[${group}]`, eol, group, isHeader: true }, line]);
}

/** 删掉一项，其他行原样保留 */
export function removeIni(text: string, group: string, key: string): string {
  const lines = linesOf(text);
  const rest = lines.filter((l) => !(l.group === group && l.key === key));
  return rest.length === lines.length ? text : join(text, rest);
}
