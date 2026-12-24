// 把仓库里存的软件设置还原到本机。planRestore 只读；applyRestore 才写文件。
// 仓库里的内容不可信：能写哪些文件、哪些设置项，只由本机的规则（catalog/settings.yaml）决定。
import { isDeepStrictEqual } from "node:util";
import { backupStamp, joinFor } from "./common.ts";
import { removeIni, setIni } from "./ini.ts";
import { removeJsonc, setJsonc } from "./jsonc-edit.ts";
import { backupRegistrySettings, isDwords, writeRegistrySettings } from "./registry-settings.ts";
import type { StoredAppSettings } from "./settings-file.ts";
import { type AppSettingsRule, baseName, isIni, isObject, type KeyRule, listVaults, type FileRule, matches, parseFile, pickKeys, readSource, settingsDir, type SettingsRules, settingsRules } from "./settings.ts";
import type { Sys } from "./sys.ts";

interface RestoreTarget {
  app: string;
  /** 本机的 Obsidian 仓库名称 */
  vault?: string;
  /** 文件名，如 settings.json；整个软件都跳过时没有 */
  file?: string;
}

export interface RestoreChange extends RestoreTarget {
  file: string;
  path: string;
  /** 会改动的设置项，写法和扫描一致，如「terminal > dock」 */
  settings: string[];
  /** 其中本机已经有、而且值不同的，写入后原来的值就没了；没有时不写这一项 */
  replaced?: string[];
  /** 本机现在的内容，没有这个文件时为 undefined。可能含有密钥，不要显示 */
  before: string | undefined;
  /** 要写入的完整内容。同样不要显示 */
  after: string;
  /** 要等软件装好才会有的文件夹 */
  needsDir?: string;
  /** 存在注册表里：path 是注册表的位置，before、after 是 JSON */
  registry?: FileRule;
}

export interface RestoreSkip extends RestoreTarget {
  reason: string;
}

export interface RestorePlan {
  changes: RestoreChange[];
  skipped: RestoreSkip[];
}

export interface RestoreResult extends RestoreTarget {
  file: string;
  path: string;
  ok: boolean;
  /** 没有成功的原因 */
  reason?: string;
  /** 原来的文件备份在哪；原来没有文件时没有 */
  backup?: string;
}

/** 仓库里的名称会显示在终端里，去掉控制字符 */
const clean = (text: string) => text.replace(/[\x00-\x1f\x7f-\x9f]/g, "");

/** 每个设置项的位置和值；picked 是 pickKeys 过滤后的结果 */
function entriesOf(picked: Record<string, unknown>, rules: KeyRule[]): { path: string[]; value: unknown }[] {
  return Object.entries(picked).flatMap(([name, value]) => {
    if (rules.some((r) => typeof r === "string" && matches(r, name))) return [{ path: [name], value }];
    const nested = rules.find((r) => typeof r === "object" && Object.hasOwn(r, name)) as Record<string, KeyRule[]>;
    return entriesOf(value as Record<string, unknown>, nested[name]!).map((e) => ({ path: [name, ...e.path], value: e.value }));
  });
}

/** 这一项在本机的值，没有设过时为 undefined；外层不是对象时会被整个换掉，返回外层 */
function localValue(local: unknown, path: string[]): unknown {
  let value = local;
  for (const name of path) {
    if (!isObject(value)) return value;
    if (!Object.hasOwn(value, name)) return undefined;
    value = value[name];
  }
  return value;
}

const isEmpty = (content: unknown) => typeof content === "object" && content !== null && Object.keys(content).length === 0;

const readIfExists = async (sys: Sys, path: string) => ((await sys.exists(path)) ? await sys.readFile(path) : undefined);

/** 软件的文件夹要等装好才有、而且现在没有：没有地方放设置 */
export async function hasNoPlace(sys: Sys, app: string, rules: SettingsRules = settingsRules): Promise<boolean> {
  const rule = Object.hasOwn(rules, app) ? rules[app]! : undefined;
  return rule?.installed_dir === true && (await settingsDir(rule, sys))?.found === false;
}

interface VaultOptions {
  /** 用到本机的哪些 Obsidian 仓库；默认全部 */
  use?: (path: string) => boolean;
  /** 本机还没有仓库时，写到这个文件夹（可以还不存在） */
  fallback?: string;
  /** 上次同步的设置：那时有、现在清单里删掉了，本机也没改过的，跟着删 */
  base?: StoredAppSettings[];
}

/** 设置所在的文件夹，有几个仓库时有几个；不能还原时返回原因 */
async function findDirs(sys: Sys, app: string, rules: SettingsRules, { use = () => true, fallback }: VaultOptions): Promise<{ dir: string; vault?: string }[] | { reason: string }> {
  const dir = [rules[app]!.dir[sys.platform] ?? []].flat()[0];
  if (dir === undefined) return { reason: "这个系统还不支持" };
  let vaults: string[] | undefined;
  try {
    vaults = await listVaults(app, sys, rules);
  } catch {
    return { reason: "找不到本机 Obsidian 仓库的位置" };
  }
  if (!vaults) return [{ dir: (await settingsDir(rules[app]!, sys))?.dir ?? dir }];
  if (vaults.length === 0 && fallback !== undefined) return [{ dir: joinFor(sys.platform, fallback, dir) }];
  if (vaults.length === 0) return { reason: "本机还没有仓库。先在 Obsidian 里打开一个文件夹，再运行 kp sync" };
  return vaults.filter(use).map((v) => ({ dir: joinFor(sys.platform, v, dir), vault: clean(baseName(v)) }));
}

/** 本机有没有这个软件的设置文件；设置分仓库的看有没有仓库 */
export async function hasLocalSettings(sys: Sys, app: string, rules: SettingsRules = settingsRules): Promise<boolean> {
  if (!Object.hasOwn(rules, app)) return false;
  const dirs = await findDirs(sys, app, rules, {});
  if ("reason" in dirs) return false;
  for (const { dir, vault } of dirs) {
    if (vault !== undefined) return true;
    // 读不了的也算有
    for (const [file, rule] of Object.entries(rules[app]!.files)) if ((await readSource(sys, rule, joinFor(sys.platform, dir, file)).catch(() => "")) !== undefined) return true;
  }
  return false;
}

/** 比较仓库和本机的设置，列出要改的文件（只读，不改动电脑） */
export async function planRestore(sys: Sys, stored: StoredAppSettings[], rules: SettingsRules = settingsRules, vaults: VaultOptions = {}): Promise<RestorePlan> {
  const plan: RestorePlan = { changes: [], skipped: [] };
  for (const item of stored) {
    const target = { app: clean(item.app) };
    const skip = (reason: string, file?: string) => void plan.skipped.push({ ...target, ...(file !== undefined && { file }), reason });

    const same = stored.filter((s) => s.app === item.app);
    if (same.length > 1) {
      if (same[0] === item) skip("保存了几份同名的设置，不知道该用哪份");
      continue;
    }
    const rule = Object.hasOwn(rules, item.app) ? rules[item.app] : undefined;
    if (!rule) {
      skip("这个版本的 kp 不认识这个软件");
      continue;
    }
    const dirs = await findDirs(sys, item.app, rules, vaults);
    if ("reason" in dirs) {
      skip(dirs.reason);
      continue;
    }
    for (const name of Object.keys(item.files)) if (!Object.hasOwn(rule.files, name)) skip("这个文件不在同步范围内", clean(name));

    for (const at of dirs) await planDir(item, rule, at);
  }
  return plan;

  async function planDir(item: StoredAppSettings, rule: AppSettingsRule, at: { dir: string; vault?: string }): Promise<void> {
    const target = { app: clean(item.app), ...(at.vault !== undefined && { vault: at.vault }) };
    const skip = (reason: string, file?: string) => void plan.skipped.push({ ...target, ...(file !== undefined && { file }), reason });

    // 文件名取自规则，不取自仓库
    for (const [file, fileRule] of Object.entries(rule.files)) {
      if (!Object.hasOwn(item.files, file)) continue;
      const content = item.files[file];
      if (fileRule.os_specific && item.platform !== sys.platform) {
        skip(`${fileRule.label ?? file}只在相同系统之间同步`, file);
        continue;
      }
      if (!isObject(content) && !(fileRule.whole && Array.isArray(content))) {
        skip("保存的内容有误", file);
        continue;
      }
      if ((fileRule.format === "ini" && !isIni(content)) || (fileRule.format === "registry" && !isDwords(content as Record<string, unknown>))) {
        skip("保存的内容有误", file);
        continue;
      }
      const path = joinFor(sys.platform, at.dir, file);
      try {
        // 替换文件会把链接变成普通文件，原来指向的文件就不再生效
        if (fileRule.format !== "registry" && (await sys.isLink(path))) {
          skip("本机的这个文件是链接，没有改动", file);
          continue;
        }
        const before = await readSource(sys, fileRule, path);
        // 读成文字时已经丢了内容（不是 UTF-8），写回去和备份都会损坏
        if (before?.includes("\uFFFD")) {
          skip("本机的这个文件编码不是 UTF-8，没有改动", file);
          continue;
        }
        let local: unknown;
        try {
          local = parseFile(fileRule, before ?? "");
          if (!fileRule.whole && !isObject(local)) throw new Error();
        } catch {
          skip("本机的这个文件格式有误，没有改动", file);
          continue;
        }

        const settings: string[] = [];
        const replaced: string[] = [];
        let after = before ?? "";
        if (fileRule.whole) {
          if (before === undefined || !isDeepStrictEqual(local, content)) {
            settings.push(fileRule.label ?? file);
            // 空的没有内容可丢
            if (before !== undefined && !isEmpty(local)) replaced.push(fileRule.label ?? file);
            after = `${JSON.stringify(content, null, 2)}\n`;
          }
        } else {
          const isIniFile = fileRule.format === "ini";
          const keys = fileRule.keys ?? [];
          const { picked, skipped } = pickKeys(content as Record<string, unknown>, keys);
          if (skipped.length > 0) skip(`有 ${skipped.length} 项不在同步范围内，没有写入`, file);
          for (const entry of entriesOf(picked, keys)) {
            const next = isIniFile ? setIni(after, entry.path[0]!, entry.path[1]!, entry.value as string) : setJsonc(after, entry.path, entry.value);
            if (next !== after) {
              const name = clean(entry.path.join(" > "));
              settings.push(name);
              if (localValue(local, entry.path) !== undefined) replaced.push(name);
            }
            after = next;
          }
          const old = vaults.base?.find((s) => s.app === item.app)?.files[file];
          for (const entry of isObject(old) ? entriesOf(pickKeys(old, keys).picked, keys) : []) {
            if (localValue(content, entry.path) !== undefined || !isDeepStrictEqual(localValue(local, entry.path), entry.value)) continue;
            const next = isIniFile ? removeIni(after, entry.path[0]!, entry.path[1]!) : removeJsonc(after, entry.path);
            if (next !== after) settings.push(clean(entry.path.join(" > ")));
            after = next;
          }
        }
        if (settings.length > 0) plan.changes.push({ ...target, file, path, settings, ...(replaced.length > 0 && { replaced }), ...(rule.installed_dir && { needsDir: at.dir }), ...(fileRule.format === "registry" && { registry: fileRule }), before, after });
      } catch {
        // 不带出错的原文：里面可能有用户的内容
        skip(fileRule.format === "registry" ? "本机的这项设置读不了，没有改动" : "本机的这个文件读不了", file);
      }
    }
  }
}

const KEEP_BACKUPS = 3;

/** 只留最近几份和最早的一份（用户原来的设置），latest 是这次的，一定留下。删不掉时不影响还原 */
export async function pruneBackups(sys: Sys, path: string, latest: string): Promise<void> {
  try {
    const prefix = `${baseName(path)}.kitport-backup-`;
    const dir = path.slice(0, -baseName(path).length);
    const old: { file: string; stamp: string; n: number }[] = [];
    for (const name of await sys.readDir(dir)) {
      const [, stamp, n] = (name.startsWith(prefix) && /^(\d{8}-\d{6})(?:-(\d+))?$/.exec(name.slice(prefix.length))) || [];
      const file = `${dir}${name}`;
      if (stamp === undefined || file === latest || (await sys.isLink(file))) continue;
      // 读不了的可能是文件夹，不碰
      if ((await sys.readFile(file).catch(() => undefined)) !== undefined) old.push({ file, stamp, n: Number(n ?? 1) });
    }
    old.sort((a, b) => (a.stamp === b.stamp ? b.n - a.n : a.stamp < b.stamp ? 1 : -1));
    for (const { file } of old.slice(KEEP_BACKUPS - 1, -1)) await sys.removeFile(file).catch(() => {});
  } catch {
    // 读不了文件夹：下次再删
  }
}

async function applyRegistryChange(sys: Sys, { app, path, before, after, registry }: RestoreChange, stamp: string): Promise<Pick<RestoreResult, "ok" | "reason" | "backup">> {
  const current = () => readSource(sys, registry!, path);
  let backup: string | undefined;
  try {
    if ((await current()) !== before) return { ok: false, reason: "设置刚刚被改过，没有写入，请重新运行" };
    if (before !== undefined) backup = await backupRegistrySettings(sys, app, path, before, after, stamp);
    await writeRegistrySettings(sys, path, before, after);
    if (isDeepStrictEqual(parseFile(registry!, (await current()) ?? ""), parseFile(registry!, after))) return { ok: true, backup };
  } catch {
    // 可能写了一部分，下面恢复
  }
  try {
    await writeRegistrySettings(sys, path, await current(), before);
    if ((await current()) === before) return { ok: false, reason: "没有写成功，已恢复原状", backup };
  } catch {
    // 和恢复后内容不对一样处理
  }
  return { ok: false, reason: backup ? "没有写成功，也没能恢复，请双击备份文件恢复" : "没有写成功，请检查这个软件的设置", backup };
}

/** 写好并核对；不成时返回 false，不留下写了一半的 */
async function writeBackup(sys: Sys, file: string, text: string): Promise<boolean> {
  try {
    await sys.writeFile(file, text);
    if ((await sys.readFile(file)) === text) return true;
  } catch {
    // 和内容不对一样处理
  }
  await sys.removeFile(file).catch(() => {});
  return false;
}

async function applyChange(sys: Sys, change: RestoreChange, stamp: string): Promise<Pick<RestoreResult, "ok" | "reason" | "backup">> {
  const { path, before, after } = change;
  const temp = `${path}.kitport-tmp`;
  let backup: string | undefined;
  try {
    if (change.needsDir !== undefined && !(await sys.exists(change.needsDir))) return { ok: false, reason: "还没有它的设置文件夹。打开一次这个软件再退出，然后重新运行 kp sync" };
    if ((await sys.isLink(path)) || (await readIfExists(sys, path)) !== before) return { ok: false, reason: "文件刚刚被改过，没有写入，请重新运行" };
    if (before !== undefined) {
      const base = `${path}.kitport-backup-${stamp}`;
      let name = base;
      for (let n = 2; await sys.exists(name); n++) name = `${base}-${n}`;
      if (!(await writeBackup(sys, name, before))) return { ok: false, reason: "备份没有成功，没有写入" };
      backup = name;
    }
    await sys.writeFile(temp, after);
    await sys.renameFile(temp, path);
  } catch {
    await sys.removeFile(temp).catch(() => {});
    return { ok: false, reason: "写不进去，文件可能正在使用，或没有权限", backup };
  }

  const current = () => readIfExists(sys, path).catch(() => undefined);
  if ((await current()) === after) {
    if (backup !== undefined) await pruneBackups(sys, path, backup);
    return { ok: true, backup };
  }
  try {
    await (before === undefined ? sys.removeFile(path) : sys.writeFile(path, await sys.readFile(backup!)));
    if ((await readIfExists(sys, path)) === before) return { ok: false, reason: "写入后内容不对，已恢复原状", backup };
  } catch {
    // 和恢复后内容不对一样处理
  }
  return { ok: false, reason: backup ? "写入后内容不对，也没能恢复，请用备份手动恢复" : "写入后内容不对，请检查这个文件", backup };
}

/** 按计划写入。一个文件失败不影响其他文件；每个文件只留最近 3 份和最早的一份备份 */
export async function applyRestore(sys: Sys, plan: RestorePlan, options: { now?: Date } = {}): Promise<RestoreResult[]> {
  const stamp = backupStamp(options.now);
  const results: RestoreResult[] = [];
  for (const change of plan.changes) {
    const { app, vault, file, path } = change;
    results.push({ app, ...(vault !== undefined && { vault }), file, path, ...(await (change.registry ? applyRegistryChange : applyChange)(sys, change, stamp)) });
  }
  return results;
}

/** 这些软件里正在运行、要先关闭才能还原的。查不出来时当作没有运行：写入前后还会核对文件 */
export async function runningApps(sys: Sys, apps: string[], rules: SettingsRules = settingsRules): Promise<string[]> {
  if (sys.platform !== "windows") return [];
  const named = [...new Set(apps)].flatMap((app) => {
    const name = Object.hasOwn(rules, app) ? rules[app]!.process?.windows : undefined;
    return name ? [{ app, name: name.toLowerCase() }] : [];
  });
  if (named.length === 0) return [];
  const res = await sys.exec("tasklist", ["/FO", "CSV", "/NH"], { timeoutMs: 15000 });
  const running = new Set([...res.stdout.matchAll(/^"([^"]+)"/gm)].map((m) => m[1]!.toLowerCase()));
  return named.filter((n) => running.has(n.name)).map((n) => n.app);
}
