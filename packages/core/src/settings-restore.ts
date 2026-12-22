// 把仓库里存的软件设置还原到本机。planRestore 只读；applyRestore 才写文件。
// 仓库里的内容不可信：能写哪些文件、哪些设置项，只由本机的规则（catalog/settings.yaml）决定。
import { isDeepStrictEqual } from "node:util";
import { backupStamp, joinFor } from "./common.ts";
import { setJsonc } from "./jsonc-edit.ts";
import type { StoredAppSettings } from "./settings-file.ts";
import { type AppSettingsRule, baseName, expandDir, isObject, type KeyRule, matches, parseJsonc, pickKeys, type SettingsRules, settingsRules, vaultDirs } from "./settings.ts";
import type { Sys } from "./sys.ts";

interface RestoreTarget {
  app: string;
  vault?: string;
  /** 文件名，如 settings.json；整个软件或笔记库都跳过时没有 */
  file?: string;
}

export interface RestoreChange extends RestoreTarget {
  file: string;
  path: string;
  /** 会改动的设置项，写法和扫描一致，如「terminal > dock」 */
  settings: string[];
  /** 本机现在的内容，没有这个文件时为 undefined。可能含有密钥，不要显示 */
  before: string | undefined;
  /** 要写入的完整内容。同样不要显示 */
  after: string;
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

const readIfExists = async (sys: Sys, path: string) => ((await sys.exists(path)) ? await sys.readFile(path) : undefined);

/** 设置所在的文件夹；不能还原时返回原因 */
async function findDir(sys: Sys, stored: StoredAppSettings, rule: AppSettingsRule): Promise<{ dir: string } | { reason: string }> {
  const dir = rule.dir[sys.platform];
  if (dir === undefined) return { reason: "这个系统还不支持" };
  const listFile = rule.vaults?.[sys.platform];
  if ((listFile === undefined) !== (stored.vault === undefined)) return { reason: "保存的内容有误" };
  if (listFile === undefined) return { dir: expandDir(dir, sys) };
  let all: string[];
  try {
    all = await vaultDirs(expandDir(listFile, sys), sys);
  } catch {
    return { reason: "找不到本机笔记库的位置" };
  }
  // 同一个位置可能写法不同（末尾的斜杠），拼好再去重；列表里也可能还留着已经删掉的笔记库
  const dirs = new Set<string>();
  for (const vault of all) if (baseName(vault) === stored.vault && (await sys.exists(vault))) dirs.add(joinFor(sys.platform, vault, dir));
  const found = [...dirs];
  if (found.length === 0) return { reason: "本机没有这个笔记库" };
  if (found.length > 1) return { reason: "本机有几个同名的笔记库，不知道该用哪个" };
  return { dir: found[0]! };
}

/** 比较仓库和本机的设置，列出要改的文件（只读，不改动电脑） */
export async function planRestore(sys: Sys, stored: StoredAppSettings[], rules: SettingsRules = settingsRules): Promise<RestorePlan> {
  const plan: RestorePlan = { changes: [], skipped: [] };
  for (const item of stored) {
    const target = { app: clean(item.app), ...(item.vault !== undefined && { vault: clean(item.vault) }) };
    const skip = (reason: string, file?: string) => void plan.skipped.push({ ...target, ...(file !== undefined && { file }), reason });

    const same = stored.filter((s) => s.app === item.app && s.vault === item.vault);
    if (same.length > 1) {
      if (same[0] === item) skip("保存了几份同名的设置，不知道该用哪份");
      continue;
    }
    const rule = Object.hasOwn(rules, item.app) ? rules[item.app] : undefined;
    if (!rule) {
      skip("这个版本的 kp 不认识这个软件");
      continue;
    }
    const at = await findDir(sys, item, rule);
    if ("reason" in at) {
      skip(at.reason);
      continue;
    }
    for (const name of Object.keys(item.files)) if (!Object.hasOwn(rule.files, name)) skip("这个文件不在同步范围内", clean(name));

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
      const path = joinFor(sys.platform, at.dir, file);
      try {
        // 替换文件会把链接变成普通文件，原来指向的文件就不再生效
        if (await sys.isLink(path)) {
          skip("本机的这个文件是链接，没有改动", file);
          continue;
        }
        const before = await readIfExists(sys, path);
        // 读成文字时已经丢了内容（不是 UTF-8），写回去和备份都会损坏
        if (before?.includes("\uFFFD")) {
          skip("本机的这个文件编码不是 UTF-8，没有改动", file);
          continue;
        }
        let local: unknown;
        try {
          local = parseJsonc(before ?? "");
          if (!fileRule.whole && !isObject(local)) throw new Error();
        } catch {
          skip("本机的这个文件格式有误，没有改动", file);
          continue;
        }

        const settings: string[] = [];
        let after = before ?? "";
        if (fileRule.whole) {
          if (before === undefined || !isDeepStrictEqual(local, content)) {
            settings.push(fileRule.label ?? file);
            after = `${JSON.stringify(content, null, 2)}\n`;
          }
        } else {
          const keys = fileRule.keys ?? [];
          const { picked, skipped } = pickKeys(content as Record<string, unknown>, keys);
          if (skipped.length > 0) skip(`有 ${skipped.length} 项不在同步范围内，没有写入`, file);
          for (const entry of entriesOf(picked, keys)) {
            const next = setJsonc(after, entry.path, entry.value);
            if (next !== after) settings.push(clean(entry.path.join(" > ")));
            after = next;
          }
        }
        if (settings.length > 0) plan.changes.push({ ...target, file, path, settings, before, after });
      } catch {
        // 不带出错的原文：里面可能有用户的内容
        skip("本机的这个文件读不了", file);
      }
    }
  }
  return plan;
}

async function applyChange(sys: Sys, change: RestoreChange, stamp: string): Promise<Pick<RestoreResult, "ok" | "reason" | "backup">> {
  const { path, before, after } = change;
  const temp = `${path}.kitport-tmp`;
  let backup: string | undefined;
  try {
    if ((await sys.isLink(path)) || (await readIfExists(sys, path)) !== before) return { ok: false, reason: "文件刚刚被改过，没有写入，请重新运行" };
    if (before !== undefined) {
      const base = `${path}.kitport-backup-${stamp}`;
      let name = base;
      for (let n = 2; await sys.exists(name); n++) name = `${base}-${n}`;
      await sys.writeFile(name, before);
      if ((await sys.readFile(name)) !== before) return { ok: false, reason: "备份没有成功，没有写入" };
      backup = name;
    }
    await sys.writeFile(temp, after);
    await sys.renameFile(temp, path);
  } catch {
    await sys.removeFile(temp).catch(() => {});
    return { ok: false, reason: "写不进去，文件可能正在使用，或没有权限", backup };
  }

  const current = () => readIfExists(sys, path).catch(() => undefined);
  if ((await current()) === after) return { ok: true, backup };
  try {
    await (before === undefined ? sys.removeFile(path) : sys.writeFile(path, await sys.readFile(backup!)));
    if ((await readIfExists(sys, path)) === before) return { ok: false, reason: "写入后内容不对，已恢复原状", backup };
  } catch {
    // 和恢复后内容不对一样处理
  }
  return { ok: false, reason: backup ? "写入后内容不对，也没能恢复，请用备份手动恢复" : "写入后内容不对，请检查这个文件", backup };
}

/** 按计划写入。一个文件失败不影响其他文件；备份不会自动删除 */
export async function applyRestore(sys: Sys, plan: RestorePlan, options: { now?: Date } = {}): Promise<RestoreResult[]> {
  const stamp = backupStamp(options.now);
  const results: RestoreResult[] = [];
  for (const change of plan.changes) {
    const { app, vault, file, path } = change;
    results.push({ app, ...(vault !== undefined && { vault }), file, path, ...(await applyChange(sys, change, stamp)) });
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
