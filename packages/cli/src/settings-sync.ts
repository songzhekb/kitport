// kp sync 里的软件设置：选好软件后、下载前说明会改什么并确认，安装后再写入，这样下载时不用守着。
import { isDeepStrictEqual } from "node:util";
import {
  addReminded,
  applyRestore,
  baseName,
  documentsDir,
  findApp,
  findMissingFonts,
  fontsIn,
  hasLocalSettings,
  hasNoPlace,
  isBlank,
  listVaults,
  newVaultPath,
  parseNumbers,
  parseSettings,
  pickKeys,
  pickFolder,
  planRestore,
  readNewVault,
  readReminded,
  readSettingsFile,
  addSyncedSettings,
  readSyncedSettings,
  settingsSyncedWith,
  readVault,
  readVaultChoices,
  readVaultHistory,
  closeApp,
  runningApps,
  saveNewVault,
  saveSyncedSettings,
  saveVaultChoices,
  scanApps,
  settingsRules,
  type KitBundle,
  type MissingFont,
  type RestoreChange,
  type RestorePlan,
  type StoredAppSettings,
  type Sys,
} from "@kitport/core";
import { settingsName } from "./scan-view.ts";
import type { Look, Screen } from "./screen.ts";
import { padTo } from "./screen.ts";
import { columnWidth, type Note, type PickRow } from "./views.ts";

type Target = { app: string; vault?: string };

interface SettingsSyncIO {
  out(text: string, look?: Look): void;
  err(text: string): void;
  busy<T>(text: string, run: () => Promise<T>): Promise<T>;
  confirm(prompt: string, fallback: boolean): Promise<boolean>;
  ask<T>(prompt: string, parse: (answer: string) => T | undefined): Promise<T | undefined>;
  /** 等软件退出多久，测试时缩短 */
  closeWaitMs?: number;
  /** 能不能弹出窗口让用户选 */
  canPrompt: boolean;
  screen?: Screen;
}

const sameTarget = (a: Target, b: Target) => a.app === b.app && a.vault === b.vault;
const sameContent = (a: StoredAppSettings, b: StoredAppSettings) => JSON.stringify(a) === JSON.stringify(b);
/** 只写软件名称，不提 Obsidian 的仓库 */
const uniqueNames = (targets: Target[]) => [...new Set(targets.map((t) => appName(t.app)))].join("、");

const isInside = (path: string, dir: string) => path.startsWith(/[\\/]$/.test(dir) ? dir : `${dir}\\`);
const appName = (app: string) => settingsName({ app });

/** 本机还没有仓库时要新建的 */
interface NewVault {
  app: string;
  path: string;
  /** 建在哪个文件夹里；找不到「文档」时没有，确认后再让用户选 */
  parent?: string;
}
const isNew = (change: { app: string; path: string }, vault: NewVault | undefined) => vault !== undefined && isInside(change.path, vault.path);

/** 清单里有 Obsidian 的设置、本机还没有仓库时，准备新建的位置。waiting：已经建好，只是还没在 Obsidian 里打开 */
async function planNewVault(sys: Sys, stored: StoredAppSettings[]): Promise<{ create?: NewVault; waiting?: string }> {
  for (const { app } of stored) {
    const vaults = await listVaults(app, sys).catch(() => undefined);
    if (vaults?.length !== 0) continue;
    const made = await readNewVault(sys);
    if (made !== undefined && (await sys.exists(made))) return { waiting: made };
    const parent = await documentsDir(sys);
    // 找不到「文档」时先借用户文件夹算出有几项，写入前会换成用户选的位置
    return { create: { app: settingsName({ app }), path: await newVaultPath(sys, parent ?? sys.homeDir), parent } };
  }
  return {};
}

/** 如「12 项，快捷键」。整份替换的文件单独写出来：快捷键可以绑定要运行的命令，不能只算在项数里 */
function describeParts(changes: RestoreChange[], newVault: NewVault | undefined): string {
  const isWhole = (c: RestoreChange) => settingsRules[c.app]!.files[c.file]!.whole;
  // 几个仓库改的是同一份设置，不重复算
  const count = new Set(changes.filter((c) => !isWhole(c)).flatMap((c) => c.settings.map((s) => `${c.file} ${s}`))).size;
  const replaced = new Set(changes.filter(isWhole).flatMap((c) => c.replaced ?? []));
  const whole = [...new Set(changes.filter(isWhole).flatMap((c) => c.settings))].map((s) => (replaced.has(s) ? `${s}（整份替换）` : s));
  const parts = [...(count > 0 ? [`${count} 项`] : []), ...whole];
  if (changes.some((c) => isNew(c, newVault))) parts.push(`${newVault!.parent === undefined ? "" : "在「文档」里"}新建文件夹 ${baseName(newVault!.path)}`);
  return parts.join("，");
}

/** 如「Zed：12 项，快捷键」 */
function describeChanges(all: RestoreChange[], newVault: NewVault | undefined, vaults: string[]): string[] {
  return [...new Set(all.map((c) => c.app))].map((app) => {
    const changes = all.filter((c) => c.app === app);
    const used = vaults.length > 1 ? vaults.filter((v) => changes.some((c) => isInside(c.path, v))) : [];
    return `${appName(app)}：${describeParts(changes, newVault)}${used.length > 0 ? `，用到 ${used.map(baseName).join("、")}` : ""}`;
  });
}

/** 勾选页的一行：一个软件，或 Obsidian 的一个仓库 */
export interface RestoreRow extends PickRow {
  /** 仓库的位置，没有时是软件 */
  key: string;
  app: string;
  /** 仓库的位置；还没有仓库时没有 */
  vault?: string;
  changes: RestoreChange[];
  /** 清单里这个软件的全部设置 */
  stored?: unknown;
  /** 会换掉用户自己的设置：默认不勾选。写明为什么 */
  conflict?: "本机也改过" | "和本机现有的设置不同" | "和清单不同";
  /** 本机没装这个软件：默认不勾选 */
  missing: boolean;
}

/** 改动在哪个仓库里。仓库可能套着仓库，取最里面的 */
const vaultOf = (path: string, vaults: string[]) => vaults.filter((v) => isInside(path, v)).sort((a, b) => b.length - a.length)[0];

const rowKey = (c: RestoreChange, vaults: string[]) => vaultOf(c.path, vaults) ?? c.app;

export const isDefault = (row: RestoreRow) => row.conflict === undefined && !row.missing;

/** 会换掉的里面，有没有上次同步时还不在清单里的：那是本机自己设的 */
function replacesOwn(change: RestoreChange, synced: StoredAppSettings | undefined): boolean {
  const rule = settingsRules[change.app]!.files[change.file]!;
  const content = synced?.files[change.file];
  const before = rule.whole ? (content === undefined ? [] : [rule.label ?? change.file]) : pickKeys((content ?? {}) as Record<string, unknown>, rule.keys ?? []).synced;
  return (change.replaced ?? []).some((s) => !before.includes(s));
}

function restoreRows(changes: RestoreChange[], newVault: NewVault | undefined, vaults: string[], conflictOf: (key: string, changes: RestoreChange[]) => RestoreRow["conflict"], missingApps: string[]): RestoreRow[] {
  const keys = [...new Set(changes.map((c) => rowKey(c, vaults)))];
  const rows = keys.map((key): RestoreRow => {
    const own = changes.filter((c) => rowKey(c, vaults) === key);
    const { app, vault: name, path } = own[0]!;
    const vault = vaultOf(path, vaults);
    const missing = missingApps.includes(app);
    const conflict = missing ? undefined : conflictOf(key, own);
    const detail = `${describeParts(own, newVault)}${conflict ? `，${conflict}` : ""}${missing ? `，没有检测到 ${appName(app)}，装好后才生效` : ""}`;
    return { key, app, vault, changes: own, conflict, missing, name: settingsName(vaults.length > 1 ? { app, vault: name } : { app }), detail, group: "软件设置" };
  });
  // 仓库同名时写出位置，才分得清
  return rows.map((r) => (r.vault && rows.some((o) => o !== r && o.name === r.name) ? { ...r, detail: `${r.detail}，${r.vault}` } : r));
}

/** 选了这些时要告诉用户的 */
function restoreNotes(chosen: RestoreRow[], mustClose: (row: RestoreRow) => boolean): Note[] {
  const open = chosen.filter(mustClose);
  return [
    ...(chosen.some((r) => r.changes.some((c) => c.before !== undefined)) ? [{ text: "本机原来的设置会先备份" }] : []),
    ...(open.length > 0 ? [{ text: `应用新设置需要先关闭 ${uniqueNames(open)}，完成后会自动打开`, warn: true }] : []),
  ];
}

/** 选要还原哪些设置。notes：选了这些时要告诉用户的。按 q 时为 undefined，整个停下 */
export type ChooseRestore = (rows: RestoreRow[], notes: (chosen: RestoreRow[]) => Note[]) => Promise<RestoreRow[] | undefined>;

const describeSkips = (plan: RestorePlan) => plan.skipped.map((s) => `• ${settingsName(s)}${s.file === undefined ? "" : ` 的 ${s.file}`}：${s.reason}`);

/** 还没用过清单里的设置、也没有选过不用的仓库：默认都用，确认时可以按 s 去掉 */
async function newlyUsedVaults(sys: Sys, stored: StoredAppSettings[], choices: Record<string, boolean>, seen: Record<string, unknown>): Promise<{ found: { app: string; path: string; edited: boolean }[]; same: string[] }> {
  const found: { app: string; path: string; edited: boolean }[] = [];
  const same: string[] = [];
  for (const item of stored) {
    for (const v of (await listVaults(item.app, sys).catch(() => undefined)) ?? []) {
      if (choices[v] !== undefined) continue;
      const { changes, skipped } = await planRestore(sys, [item], undefined, { use: (p) => p === v });
      if (changes.length > 0) found.push({ app: item.app, path: v, edited: seen[v] !== undefined && !isDeepStrictEqual(await readVault(item.app, v, sys), seen[v]) });
      else if (skipped.length === 0) same.push(v);
    }
  }
  return { found, same };
}

/** 按 s 后选用到哪些仓库；三次都没看懂时返回 undefined */
async function pickVaults(vaults: string[], io: SettingsSyncIO): Promise<string[] | undefined> {
  io.out(vaults.map((v, i) => `  ${i + 1}. ${baseName(v)}  ${v}`).join("\n"));
  return io.ask("输入要用的编号，回车全部使用，n 都不用：", (a) => {
    const text = a.trim().toLowerCase();
    if (text === "") return vaults;
    if (text === "n") return [];
    return parseNumbers(text, vaults.length)?.map((n) => vaults[n - 1]!);
  });
}

/** 这些软件里没有检测到的。扫描出错（如没有 winget）时，没列出来的也算：用户可以自己勾选 */
async function notInstalled(sys: Sys, apps: string[]): Promise<string[]> {
  const scan = await scanApps(sys);
  const found = [...scan.apps, ...scan.optional].map((a) => findApp(a.source, a.id)?.key);
  return apps.filter((app) => !found.includes(app));
}

const fontKey = (name: string) => `font:${name.toLowerCase()}`;
const fontTodo = (fonts: MissingFont[]) => fonts.map((f) => `• 安装设置用到的字体 ${f.name}${f.url ? `\n  ${f.url}` : ""}`).join("\n\n");

/** 新建的仓库还没在 Obsidian 里打开时，提醒怎么打开 */
async function vaultTodo(sys: Sys, vault: string): Promise<string | undefined> {
  const app = Object.keys(settingsRules).find((a) => settingsRules[a]!.vaults);
  if (!app || !(await sys.exists(vault)) || (await listVaults(app, sys).catch(() => undefined))?.length !== 0) return undefined;
  const documents = await documentsDir(sys);
  const where = documents !== undefined && vault.startsWith(`${documents}\\`) ? `文档${vault.slice(documents.length)}` : vault;
  return `• 打开 Obsidian，选「打开本地仓库」→ ${where}，设置就会生效`;
}

/** 几件要用户做的事放在一起，一件一段 */
export const todoText = (todos: string[]): string[] => (todos.length === 0 ? [] : [(todos.some((t) => t.startsWith("•")) ? ["还要你自己做：", ...todos] : todos).join("\n\n")]);

/** 还原设置后仍然要用户自己做的事，一件一段文字；不管 kp sync 说没说过。给 kp check 用，不联网 */
export async function pendingTodos(sys: Sys): Promise<string[]> {
  const fonts = (await findMissingFonts(sys, await readSyncedSettings(sys))) ?? [];
  const made = await readNewVault(sys);
  const vault = made === undefined ? undefined : await vaultTodo(sys, made);
  return [...(fonts.length > 0 ? [fontTodo(fonts)] : []), ...(vault !== undefined ? [vault] : [])];
}

/**
 * 给 kp check 用：清单里的软件设置和本机哪里不同，一个软件一行；同时看出是哪边改的。
 * stored 是清单里的，读不到时为 undefined，只看本机在上次同步后改过没有。installed 是清单里本机装了的软件。
 * place 是哪一份清单，见 SyncedKit.place。same：每个软件都比较过，而且都一样。
 */
export async function compareSettings(sys: Sys, place: string, stored: StoredAppSettings[] | undefined, installed: string[] = []): Promise<{ lines: string[]; same: boolean }> {
  const [synced, choices, { seen }] = await Promise.all([settingsSyncedWith(sys, place), readVaultChoices(sys), readVaultHistory(sys)]);
  const lines: string[] = [];
  let same = stored !== undefined && stored.length > 0;
  for (const item of stored ?? synced) {
    const say = (text: string) => void lines.push(`• ${appName(item.app)}：${text}`);
    const base = synced.find((s) => s.app === item.app);
    const use = (path: string) => choices[path] === true;
    const { changes, skipped } = await planRestore(sys, [item], undefined, { use });
    const { found: others } = await newlyUsedVaults(sys, [item], choices, seen);
    if (changes.length + others.length + skipped.length > 0) same = false;
    if (changes.length + others.length === 0) continue;
    // 没装、也没有设置文件：不是要用户处理的事
    if (!base && !installed.includes(item.app) && !(await hasLocalSettings(sys, item.app))) continue;
    if (await isBlank(sys, item.app)) {
      say("本机还没有这些设置，运行 kp sync 取回");
      continue;
    }
    const local = others.some((v) => v.edited) || (base !== undefined && ((await planRestore(sys, [base], undefined, { use })).changes.length > 0 || changes.some((c) => replacesOwn(c, base))));
    const remote = base !== undefined && !sameContent(base, item);
    if (local && remote) say("两边都改过，运行 kp sync 选择");
    else if (local) say("本机改过，运行 kp sync 存到清单");
    else if (changes.length === 0) say("有的仓库和清单不同，运行 kp sync 选择");
    else if (remote || changes.every((c) => !c.replaced)) say("清单里的较新，运行 kp sync 取回");
    else say("和清单不同，运行 kp sync 选择");
  }
  return { lines, same };
}

/** 都是软件 ID，如 zed */
export interface AppSelection {
  /** 用户取消勾选的 */
  skipped: string[];
  /** 这次要安装的 */
  installing: string[];
  /** 哪一份清单，见 SyncedKit.place；没有时用不分地方的记录 */
  place?: string;
  /** 上次同步时的设置；没有时从记录里读 */
  base?: StoredAppSettings[];
  /** 有画面时用它选；没有时用文字提问 */
  choose?: ChooseRestore;
  /** 只看有哪些，不输出文字 */
  quiet?: boolean;
}

interface RestoreOptions {
  yes: boolean;
  dryRun: boolean;
  /** 本机改过的没有还原时，告诉用户怎么存到清单；没有时不提，后面会列出来 */
  saveWith?: string;
}

/** 安装完成后要做的事。failed：没装成功的软件，它们的设置留到下次；返回值：还原有没有失败 */
export type Restore = (failed: string[]) => Promise<boolean>;

/**
 * 读取仓库里的软件设置；没有或读不到时返回 undefined，不影响安装软件。
 * 选好软件后调用返回的函数，说明会改什么并确认；返回 "cancel" 时整个停下，什么都不做。
 */
export async function prepareSettings(
  sys: Sys,
  /** GitHub 仓库，或已经读好的清单文件 */
  source: string | KitBundle,
  options: RestoreOptions & { proxyUrl?: string },
  io: SettingsSyncIO,
): Promise<((selection: AppSelection) => Promise<Restore | "cancel" | undefined>) | undefined> {
  let text: string | undefined;
  if (typeof source === "string") {
    const read = await io.busy("正在读取软件设置…", () => readSettingsFile(sys, source, { proxyUrl: options.proxyUrl }));
    if (!read.ok) {
      io.err(`⚠ 没有读到软件设置：${read.message}`);
      return undefined;
    }
    text = read.file?.text;
  } else text = source.settings;
  if (text === undefined) return undefined;
  const all = parseSettings(text);
  if (!all) {
    io.err("⚠ 看不懂清单里的软件设置，可能是新版 kp 保存的。运行 kp update 升级后再试。");
    return undefined;
  }

  return all.length > 0 ? (selection) => confirmSettings(sys, all, selection, options, io) : undefined;
}

async function confirmSettings(sys: Sys, all: StoredAppSettings[], { skipped, installing, place, base, choose, quiet }: AppSelection, options: RestoreOptions, settingsIO: SettingsSyncIO): Promise<Restore | "cancel" | undefined> {
  const io = quiet ? { ...settingsIO, out: () => {} } : settingsIO;
  // 不装 Obsidian、本机也没有仓库：没有地方放，不提它
  const homeless = await Promise.all(all.map(async (s) => skipped.includes(s.app) && (await listVaults(s.app, sys).catch(() => undefined))?.length === 0));
  // 没装 Snipaste 这类软件：设置文件夹由安装过程创建，现在没有地方放
  const noPlace = await Promise.all(all.map(async (s) => !installing.includes(s.app) && (await hasNoPlace(sys, s.app))));
  const untold = all.filter((s, i) => noPlace[i] && !skipped.includes(s.app)).map((s) => appName(s.app));
  if (untold.length > 0) io.out(`没有找到 ${untold.join("、")} 的设置位置，没有还原${untold.length > 1 ? "它们" : "它"}的设置`);
  const stored = all.filter((_, i) => !homeless[i] && !noPlace[i]);
  const records = await readSyncedSettings(sys);
  const synced = base ?? (place === undefined ? records : await settingsSyncedWith(sys, place));
  // 仓库里的和上次同步时一样：不同之处是本机改的，不能覆盖
  // 本机一项都没有的除外：多半是重装过，设置跟着卸载删掉了，不是用户改的
  const blank = new Set<string>();
  for (const { app } of stored) if (await isBlank(sys, app)) blank.add(app);
  const known = stored.filter((s) => !blank.has(s.app) && synced.some((o) => sameContent(o, s)));
  const incoming = stored.filter((s) => !known.includes(s));
  const choices = await readVaultChoices(sys);
  let excluded: string[] = [];
  // 这次不还原的软件
  let declined: string[] = [];
  // 有没还原的内容，不能记成已同步，下次还要列出来
  let pending: string[] = [];
  // 在勾选页里确认过的行；没有用勾选页时为空
  let confirmed: Set<string> | undefined;
  const used = (path: string) => choices[path] === true && !excluded.includes(path);
  const knownPlan = await planRestore(sys, known, undefined, { use: used });
  const localChanges: Target[] = [...knownPlan.changes];
  const { seen, following = [] } = await readVaultHistory(sys);
  const { found: unsynced, same: sameVaults } = await newlyUsedVaults(sys, stored, choices, seen);
  // 上次保存之后又改过的仓库，和其他软件一样保持不变
  const kept = unsynced.filter((v) => v.edited && known.some((s) => s.app === v.app));
  localChanges.push(...kept);
  if (localChanges.length > 0 && options.saveWith !== undefined) io.out(`本机改过 ${uniqueNames(localChanges)} 的设置，没有还原。${options.saveWith}`);

  let fresh = unsynced.filter((v) => !kept.includes(v)).map((v) => v.path);
  const vaults = (await Promise.all(stored.map((s) => listVaults(s.app, sys).catch(() => undefined)))).flatMap((v) => v ?? []);
  let { create, waiting } = await planNewVault(sys, stored);
  const makePlan = async (): Promise<RestorePlan> => {
    const fallback = create?.path ?? waiting;
    const wanted = (s: StoredAppSettings) => !declined.includes(s.app);
    const a = await planRestore(sys, incoming.filter(wanted), undefined, { use: used, fallback, base: synced });
    // 新选的仓库没有按清单设过，里面多出来的是用户自己的，不能删
    const c = await planRestore(sys, fresh.length > 0 ? incoming.filter((s) => wanted(s) && settingsRules[s.app]?.vaults) : [], undefined, { use: (path) => fresh.includes(path) });
    // 新选的、新建的仓库还没用过这份设置，清单没有变化也要还原
    const again = fresh.length > 0 || create !== undefined;
    const b = await planRestore(sys, again ? known.filter((s) => wanted(s) && settingsRules[s.app]?.vaults) : [], undefined, { use: (path) => fresh.includes(path), fallback });
    // 按清单里的顺序列
    const at = (change: RestoreChange) => stored.findIndex((s) => s.app === change.app);
    return { changes: [...a.changes, ...c.changes, ...b.changes].sort((x, y) => at(x) - at(y)), skipped: [...a.skipped, ...c.skipped, ...b.skipped] };
  };
  const openable = ({ changes }: RestorePlan) => changes.filter((c) => !isNew(c, create) && !(waiting !== undefined && isInside(c.path, waiting)));
  const plan = await makePlan();
  // 没有列出来的要说明原因，不然像是漏掉了
  const mentioned = new Set([...plan.changes, ...plan.skipped, ...localChanges, ...knownPlan.skipped].map((t) => t.app));
  const isUnused = (app: string) => settingsRules[app]?.vaults !== undefined && vaults.length > 0 && vaults.every((v) => choices[v] === false);
  const same = stored.map((s) => s.app).filter((app) => !mentioned.has(app) && !isUnused(app));
  if (same.length > 0 && !choose) io.out(`✓ ${same.map(appName).join("、")} 的设置已经和清单一致`);
  const differs = plan.changes.length > 0;
  let restore = differs;
  /** 只还原 chosen；unused 是以后也不用的仓库 */
  const keepOnly = (rows: RestoreRow[], chosen: RestoreRow[], unused: RestoreRow[] = []) => {
    const left = rows.filter((r) => !chosen.includes(r));
    excluded = left.flatMap((r) => r.vault ?? []);
    fresh = fresh.filter((v) => !excluded.includes(v));
    declined = left.map((r) => r.app).filter((app) => !chosen.some((r) => r.app === app));
    // 没用过清单设置的仓库单独记，留着它不影响其他仓库记成已同步
    const isSeparate = (r: RestoreRow) => r.vault !== undefined && r.conflict !== "本机也改过" && choices[r.vault] === undefined && chosen.some((c) => c.app === r.app);
    pending = left.filter((r) => !unused.includes(r) && !isSeparate(r)).map((r) => r.app);
    if (left.some((r) => r.changes.some((c) => isNew(c, create)))) create = undefined;
  };
  if (choose) confirmed = new Set();
  // 已经告诉用户会关闭的软件
  let toldToClose: string[] = [];
  if (differs) {
    // 本机没装的软件默认不还原：设置写了也没有软件用。有设置文件或仓库的当作装了
    const unsure: string[] = [];
    for (const app of new Set(plan.changes.map((c) => c.app))) {
      if (!installing.includes(app) && !(waiting !== undefined && settingsRules[app]?.vaults) && !(await hasLocalSettings(sys, app))) unsure.push(app);
    }
    const missing = unsure.length > 0 ? await io.busy("正在检查已安装的软件…", () => notInstalled(sys, unsure)) : [];
    // 还没在 Obsidian 里打开的文件夹，不用先关闭 Obsidian
    const running = await runningApps(sys, openable(plan).map((c) => c.app));
    toldToClose = running;
    // 上次同步后本机也改过：两边都改了，默认不替换
    const edited = [
      ...(await planRestore(sys, synced.filter((s) => !blank.has(s.app) && plan.changes.some((c) => s.app === c.app)), undefined, { use: used })).changes,
      ...unsynced.filter((v) => v.edited && fresh.includes(v.path)),
    ];
    const editedKeys = new Set(edited.map((e) => ("file" in e ? rowKey(e, vaults) : e.path)));
    const conflictOf = (key: string, changes: RestoreChange[]): RestoreRow["conflict"] => {
      if (editedKeys.has(key)) return "本机也改过";
      const base = synced.find((s) => s.app === changes[0]!.app);
      const isVault = vaults.includes(key);
      if (isVault && choices[key] === undefined && following.includes(key)) return undefined;
      if (base && (!isVault || choices[key] === true)) return changes.some((c) => replacesOwn(c, base)) ? "本机也改过" : undefined;
      if (!changes.some((c) => c.replaced)) return undefined;
      return isVault && seen[key] !== undefined ? "和清单不同" : "和本机现有的设置不同";
    };
    const rows = restoreRows(plan.changes, create, vaults, conflictOf, missing).map((r) => ({ ...r, stored: stored.find((s) => s.app === r.app)?.files }));
    const mustClose = (row: RestoreRow) => running.includes(row.app) && openable({ changes: row.changes, skipped: [] }).length > 0;
    if (confirmed) {
      const answer = await choose!(rows, (picked) => restoreNotes(picked, mustClose));
      if (!answer) return "cancel";
      const chosen = answer;
      // 默认就没勾的，用户没有动它，不算选了不用
      const dropped = rows.filter((r) => r.vault && isDefault(r) && !chosen.includes(r));
      // 还有别的仓库在用，才是不用这几个；全部取消勾选只是这次不还原
      const others = chosen.some((r) => r.vault) || vaults.some((v) => choices[v] === true && !dropped.some((r) => r.vault === v));
      const unused = others ? dropped : [];
      keepOnly(rows, chosen, unused);
      confirmed = new Set(chosen.map((r) => r.key));
      await saveVaultChoices(sys, unused.map((r) => r.vault!), false);
    } else {
      const shown = rows.filter(isDefault);
      const conflicts = rows.filter((r) => r.conflict !== undefined);
      if (missing.length > 0) io.out(`没有检测到 ${missing.map(appName).join("、")}，没有还原${missing.length > 1 ? "它们" : "它"}的设置`);
      const open = shown.filter(mustClose);
      if (shown.length > 0) {
        io.out(
          [
            "会还原这些软件设置，本机原来的设置先备份：",
            ...describeChanges(shown.flatMap((r) => r.changes), create, vaults),
            ...(open.length > 0 ? [options.yes || options.dryRun ? `⚠ 请先关闭 ${uniqueNames(open)}，否则还原不了。` : `应用新设置需要先关闭 ${uniqueNames(open)}，完成后会自动打开。`] : []),
          ].join("\n"),
        );
      }
      if (conflicts.length > 0) {
        // 正在用的终端显示不了勾选页时，再运行一次也不能选
        const where = io.canPrompt && !io.screen ? "在 Windows Terminal 里运行 kp sync" : "运行 kp sync";
        io.out(
          [...new Set(conflicts.map((r) => r.conflict!))]
            .map((reason) => `${options.dryRun ? "不会还原" : "没有还原"} ${conflicts.filter((r) => r.conflict === reason).map((r) => r.name).join("、").replace(/[^）]$/, "$& ")}的设置：${reason.replace("的设置", "的")}。${where} 可以选择`)
            .join("\n"),
        );
      }
      if (shown.length < rows.length) keepOnly(rows, shown);
      if (!options.dryRun && !options.yes && shown.length > 0) {
        const no = `n 不还原${installing.length > 0 ? "（软件照样安装）" : ""}`;
        const touched = vaults.length > 1 ? shown.flatMap((r) => r.vault ?? []) : [];
        if (touched.length > 0) {
          const answer = await io.ask(`回车还原，${no}，s 选仓库：`, (a) => {
            const text = a.trim().toLowerCase() || "y";
            return ["y", "n", "s"].includes(text) ? text : undefined;
          });
          const picked = answer === "s" ? await pickVaults(touched, io) : answer === "y" ? touched : undefined;
          restore = picked !== undefined;
          if (picked) {
            const unused = touched.filter((v) => !picked.includes(v));
            excluded.push(...unused);
            fresh = fresh.filter((v) => !unused.includes(v));
            await saveVaultChoices(sys, unused, false);
          }
        } else restore = await io.confirm(`还原？回车还原，${no}：`, true);
      }
    }
  }
  if (options.dryRun) {
    const skips = describeSkips(plan);
    if (skips.length > 0) io.out(["不会还原：", ...skips].join("\n"));
    return undefined;
  }
  // 只看有哪些：还没有选，不记
  if (quiet) return undefined;
  // 本来就一样的当作已经在用：以后在本机改了，不会当成新仓库
  await saveVaultChoices(sys, sameVaults, true);

  // 不建新仓库的原因；Obsidian 跳过，其他照常
  let noVault: string | undefined;
  if (restore && create && !create.parent && plan.changes.some((c) => isNew(c, create))) {
    let parent: string | undefined;
    if (io.canPrompt) {
      io.out(`找不到「文档」文件夹，请在弹出的窗口里选择 ${baseName(create.path)} 建在哪里。`);
      parent = await io.busy("等待选择…", () => pickFolder(sys, `选择 ${baseName(create!.path)} 建在哪里`, sys.homeDir));
    }
    if (parent) create = { ...create, path: await newVaultPath(sys, parent), parent };
    else noVault = parent === "" ? "没有选择位置，没有新建仓库" : "找不到「文档」文件夹，没有新建仓库";
  }

  /** 一段文字，画面里是一步，里面写 look；没有内容时不输出 */
  const say = (lines: string[], step: string, look = lines) => {
    for (const [i, line] of lines.entries()) io.out(line, i === 0 ? { step, lines: look } : { lines: [] });
  };

  /** 关闭这些软件；返回关掉的，和怎么重新打开 */
  const closeAll = async (apps: string[]) => {
    const closed: { app: string; run: () => Promise<boolean> }[] = [];
    for (const app of apps) {
      const name = appName(app);
      // 确认之后才打开的，用户还不知道会关闭
      if (!toldToClose.includes(app) && !(await io.confirm(`应用新设置需要先关闭 ${name}，完成后会自动打开。现在关闭？[Y/n] `, true))) continue;
      const res = await io.busy(`正在关闭 ${name}…`, () => closeApp(sys, app, { waitMs: io.closeWaitMs }));
      let gone = res.closed;
      // 可能在等用户保存，或者是以管理员身份运行的
      for (let i = 0; !gone && i < 3; i++) {
        if (!(await io.confirm(`没能关闭 ${name}。请手动退出它，然后回车继续，n 跳过：`, true))) break;
        gone = (await runningApps(sys, [app])).length === 0;
      }
      if (gone) closed.push({ app, run: res.reopen });
    }
    return closed;
  };

  return async (notReady) => {
    let failed = false;
    let made: string | undefined;
    let restored: string[] = [];
    // 本来就一样时没有要写的，但要记下已经同步过
    if (restore || !differs) {
      // 重新比较：安装期间文件可能变了，刚装的软件也可能已经生成了设置文件
      if (create) {
        const vaults = (await Promise.all(stored.map((s) => listVaults(s.app, sys).catch(() => undefined)))).flatMap((v) => v ?? []);
        if (vaults.length > 0) {
          // 安装期间用户自己建了仓库：用那个
          fresh.push(...vaults);
          create = undefined;
        } else if (create.parent && (await sys.exists(create.path))) create.path = await newVaultPath(sys, create.parent);
      }
      let waitingFor: string[] = [];
      const planNow = async () => {
        const now = await makePlan();
        // 没装好的软件：这次不写，也不记成已同步
        waitingFor = [...new Set(now.changes.map((c) => c.app))].filter((app) => notReady.includes(app));
        now.changes = now.changes.filter((c) => !notReady.includes(c.app));
        now.skipped = now.skipped.filter((s) => !notReady.includes(s.app));
        pending.push(...notReady);
        if (notReady.some((app) => settingsRules[app]?.vaults)) fresh = [];
        if (confirmed) {
          // 确认之后才出现的改动，用户没看过：留到下次
          const extra = now.changes.filter((c) => !confirmed!.has(rowKey(c, vaults)));
          now.changes = now.changes.filter((c) => !extra.includes(c));
          pending.push(...extra.map((c) => c.app));
        }
        if (noVault && create && now.changes.some((c) => isNew(c, create))) {
          now.changes = now.changes.filter((c) => !isNew(c, create));
          now.skipped = [...now.skipped.filter((s) => settingsName(s) !== create!.app), ...stored.filter((s) => settingsName({ app: s.app }) === create!.app).map((s) => ({ app: s.app, reason: noVault! }))];
        }
        return now;
      };
      let now = await planNow();
      let running = await runningApps(sys, openable(now).map((c) => c.app));
      const reopen = running.length > 0 && io.canPrompt && !options.yes ? await closeAll(running) : [];
      if (reopen.length > 0) {
        // 软件退出时会把设置写回文件，要重新比较
        now = await planNow();
        running = await runningApps(sys, openable(now).map((c) => c.app));
      }
      const open = openable(now).filter((c) => running.includes(c.app));
      const results = await applyRestore(sys, { ...now, changes: now.changes.filter((c) => !open.includes(c)) });
      const notOpened: string[] = [];
      for (const { app, run } of reopen) if (!(await run())) notOpened.push(appName(app));
      const bad = results.filter((r) => !r.ok);
      const good = results.filter((r) => r.ok && !bad.some((b) => sameTarget(b, r)));
      const backups = results.flatMap((r) => (r.backup ? [r.backup] : []));
      const regBackups = backups.filter((b) => b.endsWith(".reg"));
      failed = bad.length + open.length > 0;
      restored = good.map((r) => r.app);
      const skips = describeSkips(now);
      const lines = [
        ...(good.length > 0 ? [`✓ 已还原设置：${uniqueNames(good)}`] : []),
        ...bad.map((b) => `✗ ${settingsName(b)} 的 ${b.file}：${b.reason}`),
        ...(waitingFor.length > 0 ? [`${waitingFor.map(appName).join("、")} 没有装好，设置下次再还原`] : []),
        ...(open.length > 0 ? [`✗ ${uniqueNames(open)} 正在运行，没有还原设置。关闭后重新运行 kp sync`] : []),
        ...(notOpened.length > 0 ? [`没能重新打开 ${notOpened.join("、")}，请手动打开`] : []),
        ...(skips.length > 0 ? [["", "没有还原：", "", ...skips].join("\n")] : []),
        ...(backups.length > regBackups.length ? ["\n本机原来的设置已备份，和设置文件在同一文件夹，文件名带 kitport-backup。"] : []),
        ...(regBackups.length > 0 ? [`\n${uniqueNames(results.filter((r) => r.backup?.endsWith(".reg")))} 原来的设置备份在 ${regBackups.join("、")}，双击就能换回去。`] : []),
      ];
      const apps = [...new Set(good.map((r) => appName(r.app)))];
      const width = columnWidth(apps);
      const saved = (name: string) => (results.some((r) => appName(r.app) === name && r.backup && !r.backup.endsWith(".reg")) ? "原来的已备份在同一文件夹" : "");
      // 画面里一个软件一行，备份写在后面
      say(lines, "还原设置", [...apps.map((n) => `✓ ${saved(n) ? padTo(n, width) + saved(n) : n}`), ...lines.slice(good.length > 0 ? 1 : 0).filter((l) => !l.startsWith("\n本机原来的设置已备份"))]);
      const problems = [...bad, ...open, ...now.skipped];
      const done = incoming.filter((s) => !pending.includes(s.app) && !problems.some((p) => p.app === s.app));
      if (done.length > 0) await saveSyncedSettings(sys, [...records.filter((o) => !done.some((d) => d.app === o.app)), ...done]);
      if (place !== undefined) await addSyncedSettings(sys, place, done);
      if (create && good.some((r) => isNew(r, create))) {
        made = create.path;
        await saveNewVault(sys, made);
        // 打开后就是普通的仓库，不用再问
        await saveVaultChoices(sys, [made], true);
      }
      // 没写成功的不记，下次还会再还原
      const names = new Set(problems.map((p) => p.vault));
      await saveVaultChoices(sys, fresh.filter((v) => !names.has(baseName(v))), true);
    }
    // 要用户自己做的事，每件只在这里说一次；没做完的 kp check 会列出
    const reminded = await readReminded(sys);
    const todos: string[] = [];
    const told: string[] = [];
    // 没有还原的软件，它用到的字体不提
    const used = [...(await readSyncedSettings(sys)).filter((s) => !restored.includes(s.app)), ...stored.filter((s) => restored.includes(s.app))];
    if (fontsIn(used).some((f) => !reminded.includes(fontKey(f)))) {
      const missing = await io.busy("正在检查字体…", () => findMissingFonts(sys, used));
      const fonts = missing?.filter((f) => !reminded.includes(fontKey(f.name)));
      if (!fonts) todos.push("⚠ 没能检查设置用到的字体是否已安装。");
      else if (fonts.length > 0) todos.push(fontTodo(fonts));
      told.push(...(fonts ?? []).map((f) => fontKey(f.name)));
    }
    const vault = made ?? waiting;
    if (vault !== undefined && !reminded.includes(`vault:${vault}`)) {
      // 安装期间可能已经打开了
      const todo = await vaultTodo(sys, vault);
      if (todo !== undefined) {
        todos.push(todo);
        told.push(`vault:${vault}`);
      }
    }
    say(todoText(todos), "还要你自己做", todos);
    await addReminded(sys, told);
    return failed;
  };
}
