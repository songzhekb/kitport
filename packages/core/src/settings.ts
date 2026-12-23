// 读取本机的软件设置（只读，不改动电脑）。规则在 catalog/settings.yaml：只取里面列出的设置项，
// 其余的只记名称，不记内容——用户可能在设置文件里填了密钥。
import { isDeepStrictEqual } from "node:util";
import rawRules from "../../../catalog/settings.yaml";
import { joinFor } from "./common.ts";
import { type Ini, isIniValue, parseIni } from "./ini.ts";
import { readRegistrySettings } from "./registry-settings.ts";
import { readInstallDir } from "./state.ts";
import type { Platform, Sys } from "./sys.ts";

/** 允许的设置项：名称（整项都取，末尾可以写 *），或「名称: [子项]」 */
export type KeyRule = string | Record<string, KeyRule[]>;

export interface FileRule {
  /** 不写就是 JSON */
  format?: "ini" | "registry";
  keys?: KeyRule[];
  /** 不同步、也不用告诉用户的（软件自己的运行记录），写法和 keys 一样 */
  ignored?: KeyRule[];
  whole?: boolean;
  label?: string;
  /** 设置项给用户看的名称 */
  names?: Record<string, string>;
  os_specific?: boolean;
  fonts?: KeyRule[];
}

export interface AppSettingsRule {
  /** 有几个可能的位置（商店版、官网版）时按顺序写 */
  dir: Partial<Record<Platform, string | string[]>>;
  /** 文件夹由软件的安装过程创建，没有时不能替它建 */
  installed_dir?: boolean;
  vaults?: Partial<Record<Platform, string>>;
  /** 运行时会把设置写回文件的软件的进程名 */
  process?: Partial<Record<Platform, string>>;
  /** 让正在运行的软件退出的命令行参数；没有时通知它关闭窗口 */
  exit_args?: string[];
  /** 商店版：id 用来打开，alias 是它在命令行里的程序名 */
  store?: { id: string; alias: string };
  builtin_fonts?: string[];
  files: Record<string, FileRule>;
}

export type SettingsRules = Record<string, AppSettingsRule>;

export const settingsRules = (rawRules as { settings: SettingsRules }).settings;

type Json = Record<string, unknown>;

export interface SettingsFile {
  name: string;
  /** 只含允许同步的设置项；whole 的文件是全部内容 */
  content: unknown;
}

type Files = Record<string, unknown>;

export interface VaultSettings {
  path: string;
  /** 文件名 → 允许同步的内容 */
  files: Files;
}

/** 以前同步的情况，用来看出哪个仓库的设置是后来改的 */
export interface VaultHistory {
  /** 用户选了不用清单设置的仓库：也不拿来合并 */
  unused: string[];
  /** 仓库的位置 → kp 上次看到或写入的设置；没见过的不在里面 */
  seen: Record<string, Files>;
  /** 软件 → 上次同步的设置 */
  latest: Record<string, Files>;
  /** kp init 之前一直用着清单设置、本机没有改过的仓库：清单更新后照常跟着更新 */
  following?: string[];
}

export interface AppSettings {
  /** 软件 ID，和 apps.yaml 一致 */
  app: string;
  /** 合并自哪些仓库（Obsidian 每个仓库各有一份设置），最近打开的在前；其他软件没有 */
  vaults?: VaultSettings[];
  /** 各仓库不一样、只能以最近打开的为准的设置项 */
  conflicts?: string[];
  files: SettingsFile[];
  /** 会同步的设置项名称，子项写成「terminal > dock」 */
  synced: string[];
  /** 本机有、但不同步的设置项名称 */
  skipped: string[];
  /** 设置里用到的字体，不含软件自带的 */
  fonts: string[];
}

export interface SettingsScan {
  apps: AppSettings[];
  warnings: string[];
}

export const isObject = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);

const TOKEN = /"(?:\\.|[^"\\])*"|\/\/[^\r\n]*|\/\*[\s\S]*?\*\//g;
const TRAILING_COMMA = /"(?:\\.|[^"\\])*"|,(?=\s*[}\]])/g;

/** 解析带注释和多余逗号的 JSON（Zed、VS Code 的设置文件）；空文件当成没有设置 */
export function parseJsonc(text: string): unknown {
  const plain = text
    .replace(/^\uFEFF/, "")
    .replace(TOKEN, (t) => (t.startsWith("/") ? " " : t))
    .replace(TRAILING_COMMA, (t) => (t === "," ? " " : t));
  return plain.trim() === "" ? {} : JSON.parse(plain);
}

export const matches = (rule: string, name: string) => (rule.endsWith("*") ? name.startsWith(rule.slice(0, -1)) : name === rule);

/** 按规则取出允许的设置项；skipped 是没列入规则的 */
export function pickKeys(value: Json, rules: KeyRule[]): { picked: Json; synced: string[]; skipped: string[] } {
  const picked: [string, unknown][] = [];
  const synced: string[] = [];
  const skipped: string[] = [];
  for (const [name, v] of Object.entries(value)) {
    if (rules.some((r) => typeof r === "string" && matches(r, name))) {
      picked.push([name, v]);
      synced.push(name);
      continue;
    }
    const nested = rules.find((r) => typeof r === "object" && Object.hasOwn(r, name)) as Record<string, KeyRule[]> | undefined;
    if (!nested || !isObject(v)) {
      skipped.push(name);
      continue;
    }
    const inner = pickKeys(v, nested[name]!);
    if (inner.synced.length > 0) picked.push([name, inner.picked]);
    synced.push(...inner.synced.map((k) => `${name} > ${k}`));
    skipped.push(...inner.skipped.map((k) => `${name} > ${k}`));
  }
  return { picked: Object.fromEntries(picked), synced, skipped };
}

/** 值里的字体名：可能是一个名称、用逗号隔开的几个，或列表 */
function fontNames(value: unknown): string[] {
  if (typeof value === "string") return value.split(",").map((f) => f.trim().replace(/^(["'])(.*)\1$/, "$2")).filter(Boolean);
  if (Array.isArray(value)) return value.flatMap(fontNames);
  return isObject(value) ? Object.values(value).flatMap(fontNames) : [];
}

/** 一个设置文件里用到的字体，不含软件自带的 */
const fontsOf = (rule: AppSettingsRule, file: FileRule, content: Json) =>
  fontNames(pickKeys(content, file.fonts ?? []).picked).filter((f) => !rule.builtin_fonts?.includes(f));

/** 仓库里存的设置用到的字体；规则里没有的软件和文件跳过 */
export function fontsIn(stored: { app: string; files: Record<string, unknown> }[], rules: SettingsRules = settingsRules): string[] {
  const own = <T>(record: Record<string, T>, key: string) => (Object.hasOwn(record, key) ? record[key] : undefined);
  const fonts = stored.flatMap(({ app, files }) => {
    const rule = own(rules, app);
    return Object.entries(files).flatMap(([name, content]) => {
      const file = rule && own(rule.files, name);
      return file && isObject(content) ? fontsOf(rule, file, content) : [];
    });
  });
  return [...new Set(fonts)];
}

export const expandDir = (path: string, sys: Sys) =>
  path
    .replace(/^%APPDATA%/, () => sys.env("APPDATA") ?? joinFor("windows", sys.homeDir, "AppData", "Roaming"))
    .replace(/^%LOCALAPPDATA%/, () => sys.env("LOCALAPPDATA") ?? joinFor("windows", sys.homeDir, "AppData", "Local"));

/** 设置所在的文件夹；found：文件夹已经有了。这个系统不支持时为 undefined */
export async function settingsDir(rule: AppSettingsRule, sys: Sys): Promise<{ dir: string; found: boolean } | undefined> {
  const root = await readInstallDir(sys);
  // 用户没有选过安装位置时，不看 %APPS%
  const dirs = [rule.dir[sys.platform] ?? []].flat().flatMap((d) => (d.startsWith("%APPS%") ? (root === undefined ? [] : [joinFor(sys.platform, root, "Apps", d.slice("%APPS%".length))]) : [joinFor(sys.platform, expandDir(d, sys))]));
  if (dirs.length === 0) return undefined;
  // 几个版本都有时，用已经有设置的那个
  for (const dir of dirs) for (const file of Object.keys(rule.files)) if (await sys.exists(joinFor(sys.platform, dir, file))) return { dir, found: true };
  for (const dir of dirs) if (await sys.exists(dir)) return { dir, found: true };
  return { dir: dirs[0]!, found: false };
}

/** 读出一份设置的文字，没有时为 undefined；存在注册表里的读成 JSON */
export async function readSource(sys: Sys, rule: FileRule, path: string): Promise<string | undefined> {
  if (rule.format === "registry") return readRegistrySettings(sys, path, (rule.keys ?? []).filter((k) => typeof k === "string"));
  return (await sys.exists(path)) ? sys.readFile(path) : undefined;
}

/** 本机一项允许同步的设置都没有：还没装、刚重装过，或从没改过。分仓库的软件不算 */
export async function isBlank(sys: Sys, app: string, rules: SettingsRules = settingsRules): Promise<boolean> {
  const rule = Object.hasOwn(rules, app) ? rules[app]! : undefined;
  if (!rule || rule.vaults) return false;
  const at = await settingsDir(rule, sys);
  if (!at) return false;
  const warnings: string[] = [];
  const found = await readApp(app, rule, at.dir, sys, warnings);
  // 读不了的不算：里面可能有内容
  return warnings.length === 0 && (found?.synced.length ?? 0) === 0;
}

/** 按规则写的格式解析设置文件 */
export const parseFile = (rule: FileRule, text: string): unknown => (rule.format === "ini" ? parseIni(text) : parseJsonc(text));

/** 清单里存的 ini 内容能不能写进文件：多一个换行就能写进别的设置项 */
export const isIni = (content: unknown): content is Ini => isObject(content) && Object.values(content).every((group) => isObject(group) && Object.values(group).every(isIniValue));

/** 文件夹名就是仓库名称 */
export const baseName = (path: string) => path.split(/[\\/]/).filter(Boolean).at(-1) ?? path;

/** 仓库的位置，最近打开的在前；没装或没有打开过仓库时为空 */
export async function vaultDirs(listFile: string, sys: Sys): Promise<string[]> {
  if (!(await sys.exists(listFile))) return [];
  const list = parseJsonc(await sys.readFile(listFile));
  const vaults = isObject(list) && isObject(list.vaults) ? Object.values(list.vaults) : [];
  const opened = (v: unknown) => (isObject(v) && typeof v.ts === "number" ? v.ts : 0);
  // 同一个位置可能写法不同（末尾的斜杠）
  const paths = vaults.sort((a, b) => opened(b) - opened(a)).flatMap((v) => (isObject(v) && typeof v.path === "string" ? [joinFor(sys.platform, v.path).replace(/(?<=[^:\\/])[\\/]+$/, "")] : []));
  return [...new Set(paths)];
}

async function readApp(app: string, rule: AppSettingsRule, dir: string, sys: Sys, warnings: string[]): Promise<AppSettings | undefined> {
  const result: AppSettings = { app, files: [], synced: [], skipped: [], fonts: [] };
  const fonts = new Set<string>();
  for (const [name, file] of Object.entries(rule.files)) {
    const path = joinFor(sys.platform, dir, name);
    let content: unknown;
    try {
      const text = await readSource(sys, file, path);
      if (text === undefined) continue;
      content = parseFile(file, text);
    } catch {
      // 不带出错的原文：里面可能有用户的内容
      warnings.push(`${name} 读不了，可能格式有误：${path}`);
      continue;
    }
    if (file.whole) {
      result.files.push({ name, content });
      result.synced.push(file.label ?? name);
      continue;
    }
    if (!isObject(content)) {
      warnings.push(`${name} 读不了，可能格式有误：${path}`);
      continue;
    }
    const { picked, synced, skipped } = pickKeys(content, file.keys ?? []);
    if (synced.length > 0) result.files.push({ name, content: picked });
    result.synced.push(...synced);
    const ignored = pickKeys(content, file.ignored ?? []).synced;
    result.skipped.push(...skipped.filter((s) => !ignored.includes(s)));
    for (const font of fontsOf(rule, file, picked)) fonts.add(font);
  }
  result.fonts = [...fonts];
  return result.synced.length + result.skipped.length > 0 ? result : undefined;
}

const filesOf = (settings: AppSettings): Files => Object.fromEntries(settings.files.map((f) => [f.name, f.content]));

/** 一个仓库里允许同步的设置；读不了时为空 */
export async function readVault(app: string, path: string, sys: Sys, rules: SettingsRules = settingsRules): Promise<Files> {
  const rule = rules[app]!;
  const found = await readApp(app, rule, joinFor(sys.platform, path, [rule.dir[sys.platform]!].flat()[0]!), sys, []);
  return found ? filesOf(found) : {};
}

/**
 * 把几个仓库的设置合成一份，每项都要。同一项不一样时：上次同步后改过的优先，其次是和上次同步一样的，再其次是最近打开的。
 * 只合并最外层的设置项：现在分仓库的只有 Obsidian，它的设置没有嵌套。
 */
function mergeVaults(app: string, rule: AppSettingsRule, found: { path: string; settings: AppSettings }[], history: VaultHistory): AppSettings {
  const vaults = found.filter((f) => f.settings.synced.length > 0).map((f) => ({ path: f.path, files: filesOf(f.settings) }));
  const conflicts = new Set<string>();
  const files: SettingsFile[] = [];
  for (const [name, file] of Object.entries(rule.files)) {
    const sources = vaults.filter((v) => Object.hasOwn(v.files, name)).map((v) => ({ content: v.files[name], known: Object.hasOwn(history.seen, v.path), seen: history.seen[v.path]?.[name] }));
    if (sources.length === 0) continue;
    const latest = history.latest[app]?.[name];
    const pick = (options: { value: unknown; known: boolean; seen: unknown }[], last: unknown, label: string) => {
      const edited = options.filter((o) => o.known && !isDeepStrictEqual(o.value, o.seen));
      const same = options.filter((o) => isDeepStrictEqual(o.value, last));
      const best = [edited, same, options].find((list) => list.length > 0)!;
      if (best.some((o) => !isDeepStrictEqual(o.value, best[0]!.value))) conflicts.add(label);
      return best[0]!.value;
    };
    const at = (value: unknown, key: string) => (isObject(value) && Object.hasOwn(value, key) ? value[key] : undefined);
    const content = sources.every((s) => isObject(s.content))
      ? Object.fromEntries(
          [...new Set(sources.flatMap((s) => Object.keys(s.content as Json)))].map((key) => {
            const options = sources.filter((s) => Object.hasOwn(s.content as Json, key)).map((s) => ({ value: at(s.content, key), known: s.known, seen: at(s.seen, key) }));
            return [key, pick(options, at(latest, key), file.whole ? (file.label ?? name) : key)];
          }),
        )
      : pick(sources.map((s) => ({ value: s.content, known: s.known, seen: s.seen })), latest, file.label ?? name);
    files.push({ name, content });
  }
  const union = (list: (s: AppSettings) => string[]) => [...new Set(found.flatMap((f) => list(f.settings)))];
  const merged: AppSettings = { app, vaults, files, synced: union((s) => s.synced), skipped: union((s) => s.skipped), fonts: fontsIn([{ app, files: Object.fromEntries(files.map((f) => [f.name, f.content])) }], { [app]: rule }) };
  return conflicts.size > 0 ? { ...merged, conflicts: [...conflicts] } : merged;
}

/** 这个软件在本机的仓库；设置不分仓库的软件为 undefined。列表里可能还留着已经删掉的 */
export async function listVaults(app: string, sys: Sys, rules: SettingsRules = settingsRules): Promise<string[] | undefined> {
  const listFile = Object.hasOwn(rules, app) ? rules[app]!.vaults?.[sys.platform] : undefined;
  if (listFile === undefined) return undefined;
  const all = await vaultDirs(expandDir(listFile, sys), sys);
  const exists = await Promise.all(all.map((v) => sys.exists(v)));
  return all.filter((_, i) => exists[i]);
}

/** 读出本机各软件的设置；没有设置文件的软件不列出 */
export async function scanSettings(sys: Sys, rules: SettingsRules = settingsRules, history: VaultHistory = { unused: [], seen: {}, latest: {} }): Promise<SettingsScan> {
  const warnings: string[] = [];
  const apps: AppSettings[] = [];
  for (const [app, rule] of Object.entries(rules)) {
    const dir = [rule.dir[sys.platform] ?? []].flat()[0];
    if (dir === undefined) continue;
    const listFile = rule.vaults?.[sys.platform];
    if (listFile === undefined) {
      const at = await settingsDir(rule, sys);
      const found = at && (await readApp(app, rule, at.dir, sys, warnings));
      if (found) apps.push(found);
      continue;
    }
    const path = expandDir(listFile, sys);
    try {
      const found: { path: string; settings: AppSettings }[] = [];
      for (const vault of await vaultDirs(path, sys)) {
        if (history.unused.includes(vault)) continue;
        const settings = await readApp(app, rule, joinFor(sys.platform, vault, dir), sys, warnings);
        if (settings) found.push({ path: vault, settings });
      }
      if (found.length > 0) apps.push(mergeVaults(app, rule, found, history));
    } catch {
      warnings.push(`找不到 Obsidian 仓库的位置，${baseName(path)} 可能格式有误：${path}`);
    }
  }
  return { apps, warnings };
}
