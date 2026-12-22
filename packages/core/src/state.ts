// kitport 自己的记录：~/.kitport/state.json。
// 只记上次使用的清单地址、上次检查新版本的结果，以及 kitport 装过什么（kp reset 靠它区分「kitport 装的」和「本来就有的」）；不含凭据。
import { joinFor } from "./common.ts";
import type { Sys } from "./sys.ts";

export type InstalledKind = "runtime" | "tool" | "package" | "mise" | "gh" | "shims" | "login" | "path-order";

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
  installed: InstalledRecord[];
}

function statePath(sys: Sys): string {
  return joinFor(sys.platform, sys.homeDir, ".kitport", "state.json");
}

/** 没有记录或记录损坏时返回空 */
async function readState(sys: Sys): Promise<KitportState> {
  try {
    const data = JSON.parse(await sys.readFile(statePath(sys))) as { lastManifest?: unknown; installed?: unknown; updateCheck?: { at?: unknown; latest?: unknown } };
    const check = data?.updateCheck;
    return {
      lastManifest: typeof data?.lastManifest === "string" && data.lastManifest !== "" ? data.lastManifest : undefined,
      updateCheck: typeof check?.at === "number" ? { at: check.at, latest: typeof check.latest === "string" ? check.latest : undefined } : undefined,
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

/** kp init 选好但还没保存到 GitHub 的清单：中断后重新运行时接着保存 */
const draftPath = (sys: Sys) => joinFor(sys.platform, sys.homeDir, ".kitport", "init-draft.yaml");

export async function readInitDraft(sys: Sys): Promise<string | undefined> {
  return sys.readFile(draftPath(sys)).catch(() => undefined);
}

/** text 为 undefined 时删除。写不进去时只是中断后要重新选 */
export async function saveInitDraft(sys: Sys, text: string | undefined): Promise<void> {
  await (text === undefined ? sys.removeFile(draftPath(sys)) : sys.writeFile(draftPath(sys), text)).catch(() => {});
}
