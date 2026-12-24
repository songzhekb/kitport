// kitport 自己的记录：~/.kitport/state.json。
// 只记上次使用的清单地址、上次检查新版本的结果，以及 kitport 装过什么（kp reset 靠它区分「kitport 装的」和「本来就有的」）；不含凭据。
import { isDeepStrictEqual } from "node:util";
import { joinFor } from "./common.ts";
import { MAX_VERSIONS, type KitVersion } from "./kit-file.ts";
import { formatStored, parseSettings, type StoredAppSettings } from "./settings-file.ts";
import { isObject, settingsRules, type SettingsRules, type VaultHistory, type VaultSettings } from "./settings.ts";
import type { Sys } from "./sys.ts";

export type InstalledKind = "runtime" | "tool" | "package" | "mise" | "gh" | "mise-dir" | "shims" | "login" | "path-order";

export interface InstalledRecord {
  kind: InstalledKind;
  /** 运行环境 / 工具：mise 名称；软件：winget ID 或 brew 名称；path-order：WindowsApps 原来排在哪一项前面；其他为空 */
  name?: string;
  /** 运行环境 / 工具：清单里写的版本 */
  version?: string;
}

/** 上次检查 kp 新版本的结果 */
export interface UpdateCheck {
  /** 检查时间（毫秒） */
  at: number;
  /** 当时的最新版本；没查到时为空 */
  latest?: string;
}

/** kp sync 里选的：保存本机的，还是还原到本机 */
export type SyncAction = "save" | "restore";

interface KitportState {
  lastManifest?: string;
  /** 上次做完的是哪个 */
  lastAction?: SyncAction;
  /** 保存时选没选：如 app:winget:git.git → true。没见过的不在里面 */
  initChoices?: Record<string, boolean>;
  /** 上次在哪个文件夹里选的清单文件 */
  kitFileDir?: string;
  updateCheck?: UpdateCheck;
  /** 软件装到哪里，如 D: 或 D:\\Tools；记下后不再问。只存在本机：每台电脑的硬盘不一样 */
  installDir?: string;
  /** Obsidian 仓库的位置 → 要不要用清单里的设置；没选过的不在里面 */
  vaults?: Record<string, boolean>;
  /** Obsidian 仓库的位置 → 上次保存时的设置，只含允许同步的项；用来看出后来有没有改过 */
  vaultsSeen?: VaultHistory["seen"];
  /** 见 VaultHistory.following */
  vaultsFollowing?: string[];
  /** 替用户建好、放了设置的 Obsidian 仓库文件夹；要用户自己在 Obsidian 里打开 */
  newVault?: string;
  /** kp reset 删掉的 MISE_DATA_DIR：在那之前打开的终端里还留着 */
  removedMiseDir?: string;
  /** kp sync 里已经提醒过的事，不再说第二次，如 font:jetbrains mono */
  reminded?: string[];
  installed: InstalledRecord[];
}

function parseChoices(data: unknown): Record<string, boolean> | undefined {
  return isObject(data) ? Object.fromEntries(Object.entries(data).filter((e): e is [string, boolean] => typeof e[1] === "boolean")) : undefined;
}

function statePath(sys: Sys): string {
  return joinFor(sys.platform, sys.homeDir, ".kitport", "state.json");
}

/** 没有记录或记录损坏时返回空 */
async function readState(sys: Sys): Promise<KitportState> {
  try {
    const data = JSON.parse(await sys.readFile(statePath(sys))) as { lastManifest?: unknown; lastAction?: unknown; initChoices?: unknown; kitFileDir?: unknown; installed?: unknown; installDir?: unknown; vaults?: unknown; vaultsSeen?: unknown; vaultsFollowing?: unknown; newVault?: unknown; removedMiseDir?: unknown; reminded?: unknown; updateCheck?: { at?: unknown; latest?: unknown } };
    const check = data?.updateCheck;
    return {
      lastManifest: typeof data?.lastManifest === "string" && data.lastManifest !== "" ? data.lastManifest : undefined,
      lastAction: data?.lastAction === "save" || data?.lastAction === "restore" ? data.lastAction : undefined,
      updateCheck: typeof check?.at === "number" ? { at: check.at, latest: typeof check.latest === "string" ? check.latest : undefined } : undefined,
      initChoices: parseChoices(data?.initChoices),
      kitFileDir: typeof data?.kitFileDir === "string" ? data.kitFileDir : undefined,
      installDir: typeof data?.installDir === "string" && /^[A-Z]:/.test(data.installDir) ? data.installDir : undefined,
      vaults: isObject(data?.vaults) ? Object.fromEntries(Object.entries(data.vaults).filter((e): e is [string, boolean] => typeof e[1] === "boolean")) : undefined,
      vaultsSeen: isObject(data?.vaultsSeen) ? Object.fromEntries(Object.entries(data.vaultsSeen).filter((e): e is [string, Record<string, unknown>] => isObject(e[1]))) : undefined,
      vaultsFollowing: Array.isArray(data?.vaultsFollowing) ? data.vaultsFollowing.filter((v) => typeof v === "string") : undefined,
      removedMiseDir: typeof data?.removedMiseDir === "string" ? data.removedMiseDir : undefined,
      newVault: typeof data?.newVault === "string" ? data.newVault : undefined,
      reminded: Array.isArray(data?.reminded) ? data.reminded.filter((r) => typeof r === "string") : undefined,
      installed: Array.isArray(data?.installed) ? data.installed.filter((r) => typeof r?.kind === "string") : [],
    };
  } catch {
    return { installed: [] };
  }
}

/** 写不进去不影响命令本身 */
async function writeState(sys: Sys, state: KitportState): Promise<void> {
  try {
    // 先写临时文件再替换：安装途中会多次写，写到一半按 Ctrl+C 也不会损坏原来的记录
    const temp = `${statePath(sys)}.tmp`;
    await sys.writeFile(temp, JSON.stringify(state, null, 2) + "\n");
    await sys.renameFile(temp, statePath(sys));
  } catch {
    // 最坏情况：下次要重新输入地址，kp reset 把这次装的当作「不确定」
  }
}

const sameRecord = (a: InstalledRecord, b: InstalledRecord) =>
  a.kind === b.kind && (a.name ?? "").toLowerCase() === (b.name ?? "").toLowerCase() && a.version === b.version;

/** 上次使用的清单地址（本地清单是绝对路径） */
export async function readLastManifest(sys: Sys): Promise<string | undefined> {
  return (await readState(sys)).lastManifest;
}

/** ref 为 undefined 时清除 */
export async function saveLastManifest(sys: Sys, ref: string | undefined): Promise<void> {
  await writeState(sys, { ...(await readState(sys)), lastManifest: ref });
}

export async function readLastAction(sys: Sys): Promise<SyncAction | undefined> {
  return (await readState(sys)).lastAction;
}

export async function saveLastAction(sys: Sys, lastAction: SyncAction): Promise<void> {
  await writeState(sys, { ...(await readState(sys)), lastAction });
}

/** 没有保存过时为 undefined */
export async function readInitChoices(sys: Sys): Promise<Record<string, boolean> | undefined> {
  return (await readState(sys)).initChoices;
}

export async function saveInitChoices(sys: Sys, initChoices: Record<string, boolean>): Promise<void> {
  await writeState(sys, { ...(await readState(sys)), initChoices });
}

export async function readKitFileDir(sys: Sys): Promise<string | undefined> {
  return (await readState(sys)).kitFileDir;
}

export async function saveKitFileDir(sys: Sys, kitFileDir: string): Promise<void> {
  await writeState(sys, { ...(await readState(sys)), kitFileDir });
}

export async function readUpdateCheck(sys: Sys): Promise<UpdateCheck | undefined> {
  return (await readState(sys)).updateCheck;
}

export async function saveUpdateCheck(sys: Sys, updateCheck: UpdateCheck): Promise<void> {
  await writeState(sys, { ...(await readState(sys)), updateCheck });
}

export async function readInstallDir(sys: Sys): Promise<string | undefined> {
  return (await readState(sys)).installDir;
}

export async function saveInstallDir(sys: Sys, installDir: string): Promise<void> {
  await writeState(sys, { ...(await readState(sys)), installDir });
}

export async function readVaultChoices(sys: Sys): Promise<Record<string, boolean>> {
  return (await readState(sys)).vaults ?? {};
}

export async function saveVaultChoices(sys: Sys, paths: string[], use: boolean): Promise<void> {
  if (paths.length === 0) return;
  const state = await readState(sys);
  await writeState(sys, { ...state, vaults: { ...state.vaults, ...Object.fromEntries(paths.map((p) => [p, use])) }, vaultsSeen: Object.fromEntries(Object.entries(state.vaultsSeen ?? {}).filter(([p]) => !paths.includes(p))) });
}

export async function readNewVault(sys: Sys): Promise<string | undefined> {
  return (await readState(sys)).newVault;
}

export async function readRemovedMiseDir(sys: Sys): Promise<string | undefined> {
  return (await readState(sys)).removedMiseDir;
}

export async function saveRemovedMiseDir(sys: Sys, removedMiseDir: string): Promise<void> {
  await writeState(sys, { ...(await readState(sys)), removedMiseDir });
}

export async function saveNewVault(sys: Sys, newVault: string): Promise<void> {
  await writeState(sys, { ...(await readState(sys)), newVault });
}

export async function readReminded(sys: Sys): Promise<string[]> {
  return (await readState(sys)).reminded ?? [];
}

export async function addReminded(sys: Sys, keys: string[]): Promise<void> {
  if (keys.length === 0) return;
  const state = await readState(sys);
  await writeState(sys, { ...state, reminded: [...new Set([...(state.reminded ?? []), ...keys])] });
}

/** 刚把这些仓库的设置合成了一份：记下各自原来的样子。下次同步时重新比较，选过不用的仍然不用 */
export async function saveVaultsSeen(sys: Sys, vaults: VaultSettings[]): Promise<void> {
  if (vaults.length === 0) return;
  const state = await readState(sys);
  const unused = Object.fromEntries(Object.entries(state.vaults ?? {}).filter(([, use]) => !use));
  // 和上次写进去的一样，就是本机没有改过
  const { seen, following = [] } = await readVaultHistory(sys);
  const vaultsFollowing = vaults.filter((v) => (state.vaults?.[v.path] || following.includes(v.path)) && isDeepStrictEqual(v.files, seen[v.path])).map((v) => v.path);
  await writeState(sys, { ...state, vaults: unused, vaultsSeen: Object.fromEntries(vaults.map((v) => [v.path, v.files])), vaultsFollowing });
}

export async function readVaultHistory(sys: Sys, rules: SettingsRules = settingsRules): Promise<VaultHistory> {
  const { vaults = {}, vaultsSeen = {}, vaultsFollowing = [] } = await readState(sys);
  const synced = await readSyncedSettings(sys);
  const latest = Object.fromEntries(synced.filter((s) => Object.hasOwn(rules, s.app) && rules[s.app]!.vaults).map((s) => [s.app, s.files]));
  const used = Object.keys(vaults).filter((path) => vaults[path]);
  // 用着清单设置的仓库，上次写入的就是同步的那一份。现在只有 Obsidian 分仓库
  const files = Object.values(latest)[0];
  return { following: vaultsFollowing, unused: Object.keys(vaults).filter((path) => !vaults[path]), latest, seen: { ...(files && Object.fromEntries(used.map((path) => [path, files]))), ...vaultsSeen } };
}

export async function readInstalled(sys: Sys): Promise<InstalledRecord[]> {
  return (await readState(sys)).installed;
}

export async function addInstalled(sys: Sys, records: InstalledRecord[]): Promise<void> {
  if (records.length === 0) return;
  const state = await readState(sys);
  const added = records.filter((r) => !state.installed.some((x) => sameRecord(x, r)));
  await writeState(sys, { ...state, installed: [...state.installed, ...added] });
}

export async function removeInstalled(sys: Sys, records: InstalledRecord[]): Promise<void> {
  const state = await readState(sys);
  await writeState(sys, { ...state, installed: state.installed.filter((r) => !records.some((x) => sameRecord(x, r))) });
}

/** 选好但还没保存的：只记选了什么，内容在保存时重新扫描 */
export interface InitDraft {
  /** 每一项选没选 */
  choices: Record<string, boolean>;
  /** 其他电脑从清单里删掉、用户又勾上的 */
  addBack?: string[];
}

const draftPath = (sys: Sys) => joinFor(sys.platform, sys.homeDir, ".kitport", "init-draft.json");
/** 0.2.1 及以前存的是内容，可能已经过时：不再使用，看到就删掉 */
const OLD_DRAFTS = ["init-draft.yaml", "init-draft-settings.json", "init-draft-dropped.json", "init-draft-vaults.json", "init-draft-choices.json"];

/** 没有草稿或看不懂时为 undefined */
export async function readInitDraft(sys: Sys): Promise<InitDraft | undefined> {
  for (const name of OLD_DRAFTS) await sys.removeFile(joinFor(sys.platform, sys.homeDir, ".kitport", name)).catch(() => {});
  try {
    const data = JSON.parse(await sys.readFile(draftPath(sys))) as { choices?: unknown; addBack?: unknown };
    const choices = parseChoices(data?.choices);
    return choices && { choices, ...(Array.isArray(data.addBack) && { addBack: data.addBack.filter((k) => typeof k === "string") }) };
  } catch {
    return undefined;
  }
}

/** draft 为 undefined 时删除。写不进去时只是中断后要重新选 */
export async function saveInitDraft(sys: Sys, draft: InitDraft | undefined): Promise<void> {
  try {
    if (!draft) return await sys.removeFile(draftPath(sys));
    const temp = `${draftPath(sys)}.tmp`;
    await sys.writeFile(temp, `${JSON.stringify(draft, null, 2)}\n`);
    await sys.renameFile(temp, draftPath(sys));
  } catch {
    // 最坏情况：中断后要重新选
  }
}

/** 本机上次保存或同步完成时的清单；用来看出后来是哪边改的 */
export interface SyncedKit {
  /** 哪一份清单：github:owner/repo，或 file:清单文件的编号 */
  place: string;
  /** 那时整份清单的内容，可以交给 parseManifest */
  kit: string;
  /** 其中由本机存进去的部分；没有保存过时没有 */
  mine?: string;
  /** 本机运行过 kp sync。只运行过 init 时没有：第一次同步要默认全部安装 */
  synced?: boolean;
  /** 上次没装成功的，下次默认再装：写法和清单一致，如 packages:jq、runtimes:node */
  failed?: string[];
  /** init 时发现本机卸载了、清单里还保留着的，写法同上 */
  gone?: string[];
  /** 那时的软件设置。0.3.1 及以前没有，用不分地方的那份（synced-settings.json） */
  settings?: StoredAppSettings[];
  /** 只有文件方式用：本机存过、读过的最近几个版本，新的在前。用 addVersion 加，用 compareBundle 比较 */
  versions?: KitVersion[];
  /** 本机的变化里，用户在同步页没勾的：写法是 choices 的键，如 app:winget:git.git */
  later?: string[];
}

const syncedKitPath = (sys: Sys) => joinFor(sys.platform, sys.homeDir, ".kitport", "synced-kit.json");

/** 只留最近用过的几个地方 */
const MAX_PLACES = 5;

/** 每个地方一份，最近用的在前；0.3.1 及以前只有一份 */
async function readPlaces(sys: Sys): Promise<SyncedKit[]> {
  try {
    const saved = JSON.parse(await sys.readFile(syncedKitPath(sys))) as { places?: unknown };
    return (Array.isArray(saved.places) ? saved.places : [saved]).filter((p): p is SyncedKit => isObject(p) && typeof p.place === "string" && typeof p.kit === "string");
  } catch {
    return [];
  }
}

const isPlace = (place: string) => (s: SyncedKit) => s.place.toLowerCase() === place.toLowerCase();

const readStored = (settings: StoredAppSettings[] | undefined) => (settings === undefined ? undefined : parseSettings(formatStored(settings)));
const strings = (list: unknown[]) => list.filter((v) => typeof v === "string");

function readVersions(data: unknown[]): KitVersion[] {
  return data.flatMap((v) => {
    if (!isObject(v) || typeof v.savedAt !== "string" || typeof v.kit !== "string") return [];
    const settings = readStored(v.settings as StoredAppSettings[] | undefined);
    return [{ savedAt: v.savedAt, kit: v.kit, ...(settings && { settings }), ...(Array.isArray(v.history) && { history: strings(v.history) }) }];
  });
}

/** 最近用过的清单文件的编号：文件不在原来的位置时，靠它找 */
export async function readLastFileId(sys: Sys): Promise<string | undefined> {
  return (await readPlaces(sys)).find((p) => p.place.startsWith("file:"))?.place.slice("file:".length);
}

/** 和这个地方没有同步过时为 undefined */
export async function readSyncedKit(sys: Sys, place: string): Promise<SyncedKit | undefined> {
  try {
    const data = (await readPlaces(sys)).find(isPlace(place));
    if (!data) return undefined;
    const settings = readStored(data.settings);
    return {
      place: data.place,
      kit: data.kit,
      ...(typeof data.mine === "string" && { mine: data.mine }),
      ...(data.synced === true && { synced: true }),
      ...(settings && { settings }),
      ...(Array.isArray(data.gone) && { gone: data.gone.filter((g) => typeof g === "string") }),
      ...(Array.isArray(data.failed) && { failed: data.failed.filter((f) => typeof f === "string") }),
      ...(Array.isArray(data.versions) && { versions: readVersions(data.versions) }),
      ...(Array.isArray(data.later) && { later: strings(data.later) }),
    };
  } catch {
    return undefined;
  }
}

/** 写不进去不影响命令本身：下次当作第一次同步 */
export async function saveSyncedKit(sys: Sys, synced: SyncedKit): Promise<void> {
  try {
    const temp = `${syncedKitPath(sys)}.tmp`;
    const latest = synced.versions ? { ...synced, versions: synced.versions.slice(0, MAX_VERSIONS) } : synced;
    const places = [latest, ...(await readPlaces(sys)).filter((s) => !isPlace(synced.place)(s))].slice(0, MAX_PLACES);
    await sys.writeFile(temp, `${JSON.stringify({ places }, null, 2)}\n`);
    await sys.renameFile(temp, syncedKitPath(sys));
  } catch {
    // 最坏情况见上
  }
}

/** kp reset 把装过的都删了：以后当作没有装过，不能看成用户自己卸载的。软件设置没有删，记录留着 */
export async function forgetSyncedApps(sys: Sys): Promise<void> {
  for (const { place } of (await readPlaces(sys)).reverse()) {
    const synced = await readSyncedKit(sys, place);
    if (synced) await saveSyncedKit(sys, { place, kit: synced.kit, settings: await settingsSyncedWith(sys, place), ...(synced.versions && { versions: synced.versions }), ...(synced.later && { later: synced.later }) });
  }
}

/** 上次和这个地方同步时的软件设置，用来看出后来是哪边改的 */
export async function settingsSyncedWith(sys: Sys, place: string): Promise<StoredAppSettings[]> {
  const places = await readPlaces(sys);
  const synced = await readSyncedKit(sys, place);
  if (synced?.settings) return synced.settings;
  // 第一次用这个地方：不分地方的那份是和别处同步时记的，不能拿来比较
  if (!synced && (places.length > 0 || place.startsWith("file:"))) return [];
  return readSyncedSettings(sys);
}

/** 还原好的设置记进这个地方的记录，其他软件的不变 */
export async function addSyncedSettings(sys: Sys, place: string, done: StoredAppSettings[]): Promise<void> {
  const synced = await readSyncedKit(sys, place);
  if (synced && done.length > 0) await saveSyncedKit(sys, { ...synced, settings: [...(synced.settings ?? []).filter((o) => !done.some((d) => d.app === o.app)), ...done] });
}

const syncedPath = (sys: Sys) => joinFor(sys.platform, sys.homeDir, ".kitport", "synced-settings.json");

/** 上次同步时的软件设置，不分和哪里同步。要看是哪边改的，用 SyncedKit.settings */
export async function readSyncedSettings(sys: Sys): Promise<StoredAppSettings[]> {
  const text = await sys.readFile(syncedPath(sys)).catch(() => undefined);
  return (text !== undefined && parseSettings(text)) || [];
}

/** 写不进去时只是下次会再问一遍 */
export async function saveSyncedSettings(sys: Sys, apps: StoredAppSettings[]): Promise<void> {
  await sys.writeFile(syncedPath(sys), formatStored(apps)).catch(() => {});
}
