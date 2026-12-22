// kitport 自己的记录：~/.kitport/state.json。
// 只记上次使用的清单地址、上次检查新版本的结果，以及 kitport 装过什么（kp reset 靠它区分「kitport 装的」和「本来就有的」）；不含凭据。
import type { ManifestContent } from "./manifest-writer.ts";
import { joinFor } from "./common.ts";
import { formatStored, parseSettings, type StoredAppSettings } from "./settings-file.ts";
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

interface KitportState {
  lastManifest?: string;
  updateCheck?: UpdateCheck;
  /** 软件装到哪里，如 D: 或 D:\\Tools；记下后不再问。只存在本机：每台电脑的硬盘不一样 */
  installDir?: string;
  installed: InstalledRecord[];
}

function statePath(sys: Sys): string {
  return joinFor(sys.platform, sys.homeDir, ".kitport", "state.json");
}

/** 没有记录或记录损坏时返回空 */
async function readState(sys: Sys): Promise<KitportState> {
  try {
    const data = JSON.parse(await sys.readFile(statePath(sys))) as { lastManifest?: unknown; installed?: unknown; installDir?: unknown; updateCheck?: { at?: unknown; latest?: unknown } };
    const check = data?.updateCheck;
    return {
      lastManifest: typeof data?.lastManifest === "string" && data.lastManifest !== "" ? data.lastManifest : undefined,
      updateCheck: typeof check?.at === "number" ? { at: check.at, latest: typeof check.latest === "string" ? check.latest : undefined } : undefined,
      installDir: typeof data?.installDir === "string" && /^[A-Z]:/.test(data.installDir) ? data.installDir : undefined,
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

/** kp init 里取消勾选的：仓库里有时要删除 */
export interface DroppedItems {
  kit: ManifestContent;
  settings: { app: string; vault?: string }[];
}

/** kp init 选好但还没保存到 GitHub 的内容：中断后重新运行时接着保存 */
export interface InitDraft {
  kit: string;
  /** settings.json 的内容；没有选软件设置时为空 */
  settings?: string;
  dropped?: DroppedItems;
}

const draftPath = (sys: Sys) => joinFor(sys.platform, sys.homeDir, ".kitport", "init-draft.yaml");
const settingsDraftPath = (sys: Sys) => joinFor(sys.platform, sys.homeDir, ".kitport", "init-draft-settings.json");

const droppedDraftPath = (sys: Sys) => joinFor(sys.platform, sys.homeDir, ".kitport", "init-draft-dropped.json");

/** 看不懂时当作没有取消勾选：最多是没有删除，不会误删 */
function parseDropped(text: string | undefined): DroppedItems | undefined {
  try {
    const data = JSON.parse(text ?? "") as DroppedItems;
    return data.kit.packages && data.kit.runtimes && data.kit.tools && Array.isArray(data.settings) ? data : undefined;
  } catch {
    return undefined;
  }
}

/** 有没有草稿以清单为准：旧版本只留下清单 */
export async function readInitDraft(sys: Sys): Promise<InitDraft | undefined> {
  const read = (path: string) => sys.readFile(path).catch(() => undefined);
  const kit = await read(draftPath(sys));
  if (kit === undefined) return undefined;
  const settings = await read(settingsDraftPath(sys));
  const dropped = parseDropped(await read(droppedDraftPath(sys)));
  return { kit, ...(settings !== undefined && { settings }), ...(dropped && { dropped }) };
}

/** draft 为 undefined 时删除。写不进去时只是中断后要重新选 */
export async function saveInitDraft(sys: Sys, draft: InitDraft | undefined): Promise<void> {
  try {
    // 先删旧清单、最后写新清单：中途失败时等于没有草稿，不会把新旧两次的清单和设置配在一起
    await sys.removeFile(draftPath(sys));
    await (draft?.settings === undefined ? sys.removeFile(settingsDraftPath(sys)) : sys.writeFile(settingsDraftPath(sys), draft.settings));
    await (draft?.dropped === undefined ? sys.removeFile(droppedDraftPath(sys)) : sys.writeFile(droppedDraftPath(sys), JSON.stringify(draft.dropped)));
    if (draft) await sys.writeFile(draftPath(sys), draft.kit);
  } catch {
    // 最坏情况：中断后要重新选
  }
}

const syncedPath = (sys: Sys) => joinFor(sys.platform, sys.homeDir, ".kitport", "synced-settings.json");

/** 上次同步时的软件设置。仓库里的和它相同，说明不同之处是本机改的，不能用仓库里的覆盖 */
export async function readSyncedSettings(sys: Sys): Promise<StoredAppSettings[]> {
  const text = await sys.readFile(syncedPath(sys)).catch(() => undefined);
  return (text !== undefined && parseSettings(text)) || [];
}

/** 写不进去时只是下次会再问一遍 */
export async function saveSyncedSettings(sys: Sys, apps: StoredAppSettings[]): Promise<void> {
  await sys.writeFile(syncedPath(sys), formatStored(apps)).catch(() => {});
}
