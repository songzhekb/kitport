// 清单（team.kit.yaml / my.kit.yaml）的读取、校验与 extends 合并。
// 格式说明见 docs/manifest.md。本文件不访问文件系统和网络：
// 读取被继承的清单由调用方传入的 reader 完成，方便测试，也方便以后换成 Go 时对照行为。
import { isMap, isScalar, isSeq, LineCounter, parseDocument, type Node, type Pair, type YAMLMap } from "yaml";

export const SCHEMA_VERSION = 1;
export const MAX_EXTENDS_DEPTH = 5;

export interface PackageSpec {
  winget?: string;
  brew?: string;
  cask?: string;
}

/** 一份清单文件本身的内容（尚未合并 extends） */
export interface Manifest {
  schemaVersion: number;
  extends?: string;
  /** extends 字段在文件中的位置，用于继承失败时定位报错 */
  extendsAt?: { line: number; column: number };
  packages: Record<string, PackageSpec>;
  /** 运行环境：统一成列表，第一个是默认版本 */
  runtimes: Record<string, string[]>;
  tools: Record<string, string>;
}

export interface ManifestError {
  /** 出错的清单（reader 返回的来源名） */
  source: string;
  /** 从 1 开始；无法定位时为 0 */
  line: number;
  column: number;
  /** 出错位置的字段路径，如 packages.zed.winget；整份文件的问题为空字符串 */
  path: string;
  message: string;
}

export interface ParseResult {
  manifest?: Manifest;
  errors: ManifestError[];
}

const TOP_KEYS = ["schema_version", "extends", "packages", "runtimes", "tools"];
const PACKAGE_KEYS = ["winget", "brew", "cask"];
const PACKAGE_ID = /^[a-z0-9][a-z0-9-]*$/;
const RUNTIME_NAME = /^[a-z0-9][a-z0-9-]*$/;
const TOOL_NAME = /^[a-z0-9-]+:.+$/;
const EXTENDS_REF = /^(\.{1,2}\/[^\s?#%]+\.ya?ml|github:[A-Za-z0-9-]+\/[A-Za-z0-9._-]+(\/[^\s?#%\\]+)?)$/;

/** 编辑距离，用于提示拼错的字段名 */
function distance(a: string, b: string): number {
  const dp = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) dp[0]![j] = j;
  for (let i = 1; i <= a.length; i++)
    for (let j = 1; j <= b.length; j++)
      dp[i]![j] = Math.min(dp[i - 1]![j]! + 1, dp[i]![j - 1]! + 1, dp[i - 1]![j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
  return dp[a.length]![b.length]!;
}

function suggest(key: string, allowed: string[]): string {
  let best = "";
  let bestD = Infinity;
  for (const k of allowed) {
    const d = distance(key, k);
    if (d < bestD) [best, bestD] = [k, d];
  }
  return bestD <= 2 ? `（是不是「${best}」？）` : `（可用的字段：${allowed.join("、")}）`;
}

export function parseManifest(text: string, source: string): ParseResult {
  const errors: ManifestError[] = [];
  const lineCounter = new LineCounter();
  const doc = parseDocument(text, { lineCounter, uniqueKeys: true, prettyErrors: true });

  const at = (node: Node | Pair | null | undefined): { line: number; column: number } => {
    const range = node && "range" in node ? node.range : node && "key" in node ? (node.key as Node | null)?.range : undefined;
    if (!range) return { line: 0, column: 0 };
    const { line, col } = lineCounter.linePos(range[0]);
    return { line, column: col };
  };
  const fail = (node: Node | Pair | null | undefined, path: string, message: string) =>
    errors.push({ source, ...at(node), path, message });

  for (const e of doc.errors) {
    const pos = e.linePos?.[0];
    const detail = e.message.split("\n")[0]!.replace(/ at line \d+, column \d+:?$/, "");
    const message = e.code === "DUPLICATE_KEY" ? "字段重复出现" : `YAML 格式错误：${detail}`;
    errors.push({ source, line: pos?.line ?? 0, column: pos?.col ?? 0, path: "", message });
  }
  if (errors.length) return { errors };

  const root = doc.contents;
  if (!isMap(root)) {
    fail(root, "", "清单的最外层必须是「字段: 值」的形式");
    return { errors };
  }

  const manifest: Manifest = { schemaVersion: 0, packages: {}, runtimes: {}, tools: {} };
  let sawVersion = false;

  const keyOf = (pair: Pair): string => (isScalar(pair.key) ? String(pair.key.value) : "");
  const stringValue = (node: unknown, path: string, what: string): string | undefined => {
    if (isScalar(node) && typeof node.value === "string" && node.value.trim() !== "") return node.value;
    if (isScalar(node) && typeof node.value === "number")
      fail(node, path, `${what}要写成带引号的字符串，如 "${node.source ?? node.value}"（不加引号时 3.10 会被读成 3.1）`);
    else fail(node as Node, path, `${what}必须是非空字符串`);
    return undefined;
  };
  const mapOf = (node: unknown, path: string): YAMLMap | undefined => {
    if (isMap(node)) return node;
    if (isScalar(node) && node.value === null) return undefined; // 写了字段但没内容，视为空
    fail(node as Node, path, "这里应该是「名称: 值」的列表");
    return undefined;
  };

  for (const pair of root.items) {
    const key = keyOf(pair);
    switch (key) {
      case "schema_version": {
        sawVersion = true;
        const v = isScalar(pair.value) ? pair.value.value : undefined;
        if (v !== SCHEMA_VERSION) fail(pair.value as Node, key, `schema_version 目前只能是 ${SCHEMA_VERSION}`);
        else manifest.schemaVersion = SCHEMA_VERSION;
        break;
      }
      case "extends": {
        const ref = stringValue(pair.value, key, "extends");
        if (ref === undefined) break;
        if (!EXTENDS_REF.test(ref))
          fail(pair.value as Node, key, "extends 的写法：相对路径（如 ./team.kit.yaml）或 github:<owner>/<repo>[/<路径>]");
        else {
          manifest.extends = ref;
          manifest.extendsAt = at(pair.value as Node);
        }
        break;
      }
      case "packages": {
        const map = mapOf(pair.value, key);
        for (const p of map?.items ?? []) {
          const id = keyOf(p);
          const path = `packages.${id}`;
          if (!PACKAGE_ID.test(id)) {
            fail(p, path, "软件 ID 只能用小写字母、数字和 -，并以字母或数字开头");
            continue;
          }
          const spec: PackageSpec = {};
          let fieldError = false;
          const isNullScalar = isScalar(p.value) && p.value.value === null;
          const inner = mapOf(p.value, path);
          if (!inner && !isNullScalar) continue;
          for (const f of inner?.items ?? []) {
            const field = keyOf(f);
            if (!PACKAGE_KEYS.includes(field)) {
              fail(f, `${path}.${field}`, `不认识的字段「${field}」${suggest(field, PACKAGE_KEYS)}`);
              fieldError = true;
              continue;
            }
            const v = stringValue(f.value, `${path}.${field}`, field);
            if (v !== undefined) spec[field as keyof PackageSpec] = v;
            else fieldError = true;
          }
          if (spec.brew && spec.cask) fail(p, path, "brew 和 cask 只能写一个（命令行软件用 brew，图形界面软件用 cask）");
          else if (!fieldError && !spec.winget && !spec.brew && !spec.cask) fail(p, path, "至少要写一种安装方式：winget、brew 或 cask");
          else manifest.packages[id] = spec;
        }
        break;
      }
      case "runtimes": {
        const map = mapOf(pair.value, key);
        for (const r of map?.items ?? []) {
          const name = keyOf(r);
          const path = `runtimes.${name}`;
          if (!RUNTIME_NAME.test(name)) {
            fail(r, path, "运行环境名称只能用小写字母、数字和 -");
            continue;
          }
          if (isSeq(r.value)) {
            const versions: string[] = [];
            r.value.items.forEach((item, i) => {
              const v = versionValue(item, `${path}[${i}]`);
              if (v !== undefined) versions.push(v);
            });
            if (r.value.items.length === 0) fail(r, path, "版本列表不能为空");
            else if (versions.length === r.value.items.length) manifest.runtimes[name] = versions;
          } else {
            const v = versionValue(r.value, path);
            if (v !== undefined) manifest.runtimes[name] = [v];
          }
        }
        break;
      }
      case "tools": {
        const map = mapOf(pair.value, key);
        for (const t of map?.items ?? []) {
          const name = keyOf(t);
          const path = `tools.${name}`;
          if (!TOOL_NAME.test(name)) {
            fail(t, path, "命令行工具要写成「后端:名称」，如 npm:pnpm");
            continue;
          }
          const v = versionValue(t.value, path);
          if (v !== undefined) manifest.tools[name] = v;
        }
        break;
      }
      default:
        fail(pair, key, `不认识的字段「${key}」${suggest(key, TOP_KEYS)}`);
    }
  }

  /** 版本只能是具体版本号或前缀（22、22.11.0、zulu-21），或 latest；lts、stable 这类别名会随时间指向不同版本，团队之间无法保证一致 */
  function versionValue(node: unknown, path: string): string | undefined {
    const v = stringValue(node as Node, path, "版本");
    if (v === undefined) return undefined;
    if (v === "latest" || /^([a-z][a-z0-9-]*-)?\d[0-9a-z.+-]*$/i.test(v)) return v;
    fail(node as Node, path, `版本「${v}」不是具体的版本号。请写版本号或前缀，如 "22"、"22.11.0"、"zulu-21"（lts、stable 这类别名会随时间变化，各台电脑装到的版本可能不同）`);
    return undefined;
  }

  if (!sawVersion) errors.push({ source, line: 1, column: 1, path: "schema_version", message: "缺少 schema_version（目前写 1）" });
  return errors.length ? { errors } : { manifest, errors };
}

// ---------- extends 合并 ----------

export interface ResolvedManifest {
  /** 从最底层的父清单到入口清单的顺序 */
  sources: string[];
  packages: Record<string, PackageSpec & { from: string }>;
  runtimes: Record<string, { versions: string[]; from: string }>;
  tools: Record<string, { version: string; from: string }>;
}

/**
 * 读取一份清单。`ref` 是 extends 里写的引用；`from` 是写这个引用的清单来源（入口清单时为空）。
 * 返回读到的文本和规范化的来源名（用于报错和检测循环继承）。
 */
export type ManifestReader = (ref: string, from?: string) => Promise<{ text: string; source: string }>;

export async function loadManifest(
  entry: string,
  read: ManifestReader,
): Promise<{ resolved?: ResolvedManifest; errors: ManifestError[] }> {
  const chain: { manifest: Manifest; source: string }[] = [];
  let ref: string | undefined = entry;
  let from: string | undefined;

  // 指向「写了 extends 的那份清单」里 extends 字段的位置
  const extendsError = (message: string): { errors: ManifestError[] } => {
    const parent = chain[chain.length - 1];
    const pos = parent?.manifest.extendsAt ?? { line: 0, column: 0 };
    return { errors: [{ source: parent?.source ?? entry, ...pos, path: parent ? "extends" : "", message }] };
  };

  while (ref !== undefined) {
    let file: { text: string; source: string };
    try {
      file = await read(ref, from);
    } catch (e) {
      return extendsError(`${chain.length > 0 ? `读取「${ref}」失败` : "读取清单失败"}：${e instanceof Error ? e.message : String(e)}`);
    }
    if (chain.some((c) => c.source === file.source)) {
      const loop = [...chain.map((c) => c.source), file.source].join(" → ");
      return extendsError(`出现循环继承：${loop}`);
    }
    const { manifest, errors } = parseManifest(file.text, file.source);
    if (!manifest) return { errors };
    chain.push({ manifest, source: file.source });
    if (manifest.extends !== undefined && chain.length > MAX_EXTENDS_DEPTH) {
      return extendsError(`继承层数超过 ${MAX_EXTENDS_DEPTH} 层`);
    }
    ref = manifest.extends;
    from = file.source;
  }

  const resolved: ResolvedManifest = { sources: [], packages: {}, runtimes: {}, tools: {} };
  for (const { manifest, source } of chain.reverse()) {
    resolved.sources.push(source);
    for (const [id, spec] of Object.entries(manifest.packages)) resolved.packages[id] = { ...spec, from: source };
    for (const [name, versions] of Object.entries(manifest.runtimes)) resolved.runtimes[name] = { versions, from: source };
    for (const [name, version] of Object.entries(manifest.tools)) resolved.tools[name] = { version, from: source };
  }
  return { resolved, errors: [] };
}

/** 把错误整理成给用户看的文字，如「team.kit.yaml:7:5  packages.zed.wingt：不认识的字段…」 */
export function formatError(e: ManifestError): string {
  const where = e.line > 0 ? `${e.source}:${e.line}:${e.column}` : e.source;
  return e.path ? `${where}  ${e.path}：${e.message}` : `${where}  ${e.message}`;
}
