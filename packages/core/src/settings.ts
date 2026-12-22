// 读取本机的软件设置（只读，不改动电脑）。规则在 catalog/settings.yaml：只取里面列出的设置项，
// 其余的只记名称，不记内容——用户可能在设置文件里填了密钥。
import rawRules from "../../../catalog/settings.yaml";
import { joinFor } from "./common.ts";
import type { Platform, Sys } from "./sys.ts";

/** 允许的设置项：名称（整项都取，末尾可以写 *），或「名称: [子项]」 */
export type KeyRule = string | Record<string, KeyRule[]>;

export interface FileRule {
  keys?: KeyRule[];
  whole?: boolean;
  label?: string;
  os_specific?: boolean;
  fonts?: KeyRule[];
}

export interface AppSettingsRule {
  dir: Partial<Record<Platform, string>>;
  vaults?: Partial<Record<Platform, string>>;
  /** 运行时会把设置写回文件的软件的进程名 */
  process?: Partial<Record<Platform, string>>;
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

export interface AppSettings {
  /** 软件 ID，和 apps.yaml 一致 */
  app: string;
  /** 笔记库名称；设置不分笔记库的软件没有 */
  vault?: string;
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
  path.replace(/^%APPDATA%/, () => sys.env("APPDATA") ?? joinFor("windows", sys.homeDir, "AppData", "Roaming"));

/** 文件夹名就是笔记库名称 */
export const baseName = (path: string) => path.split(/[\\/]/).filter(Boolean).at(-1) ?? path;

/** 笔记库的位置；没装或没有打开过笔记库时为空 */
export async function vaultDirs(listFile: string, sys: Sys): Promise<string[]> {
  if (!(await sys.exists(listFile))) return [];
  const list = parseJsonc(await sys.readFile(listFile));
  const vaults = isObject(list) && isObject(list.vaults) ? Object.values(list.vaults) : [];
  return vaults.flatMap((v) => (isObject(v) && typeof v.path === "string" ? [v.path] : []));
}

async function readApp(app: string, rule: AppSettingsRule, dir: string, vault: string | undefined, sys: Sys, warnings: string[]): Promise<AppSettings | undefined> {
  const result: AppSettings = { app, ...(vault !== undefined && { vault }), files: [], synced: [], skipped: [], fonts: [] };
  const fonts = new Set<string>();
  for (const [name, file] of Object.entries(rule.files)) {
    const path = joinFor(sys.platform, dir, name);
    if (!(await sys.exists(path))) continue;
    let content: unknown;
    try {
      content = parseJsonc(await sys.readFile(path));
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
    result.skipped.push(...skipped);
    for (const font of fontsOf(rule, file, picked)) fonts.add(font);
  }
  result.fonts = [...fonts];
  return result.synced.length + result.skipped.length > 0 ? result : undefined;
}

/** 读出本机各软件的设置；没有设置文件的软件不列出 */
export async function scanSettings(sys: Sys, rules: SettingsRules = settingsRules): Promise<SettingsScan> {
  const warnings: string[] = [];
  const apps: AppSettings[] = [];
  for (const [app, rule] of Object.entries(rules)) {
    const dir = rule.dir[sys.platform];
    if (dir === undefined) continue;
    const add = async (path: string, vault?: string) => {
      const found = await readApp(app, rule, path, vault, sys, warnings);
      if (found) apps.push(found);
    };
    const listFile = rule.vaults?.[sys.platform];
    if (listFile === undefined) {
      await add(expandDir(dir, sys));
      continue;
    }
    const path = expandDir(listFile, sys);
    try {
      for (const vault of await vaultDirs(path, sys)) await add(joinFor(sys.platform, vault, dir), baseName(vault));
    } catch {
      warnings.push(`找不到笔记库的位置，${baseName(path)} 可能格式有误：${path}`);
    }
  }
  return { apps, warnings };
}
