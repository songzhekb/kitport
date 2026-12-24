// 用文件同步时：选择、查找、保留清单文件。
import {
  downloadsDir,
  findDownloadedKits,
  findKitRepos,
  isGhLoggedIn,
  isGitHubRef,
  isKitBackupPath,
  kitFilePath,
  pickKitFile,
  readBundle,
  readKitFileDir,
  replaceKitFile,
  resolvePath,
  saveKitFileDir,
  type KitBundle,
  type Sys,
} from "@kitport/core";
import { CANCELLED, cancelledLook, chooseOne, defaultAsk, withBusy, type CliIO } from "./io.ts";
import type { SyncInput } from "./sync-input.ts";

/** 保存时间，按本机时区写到分钟；读不出来时为空 */
export function savedTime({ savedAt }: KitBundle): string {
  const time = new Date(savedAt);
  if (Number.isNaN(time.getTime())) return "";
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${time.getFullYear()}-${pad(time.getMonth() + 1)}-${pad(time.getDate())} ${pad(time.getHours())}:${pad(time.getMinutes())}`;
}

const NEWER_KIT = "✗ 这个文件是新版 kp 保存的，运行 kp update 升级后再试。";
export const WHICH_KIT = "请写明清单文件，例如 kp sync D:\\kitport.json；或先运行一次 kp sync 选择。";

/** 弹窗选清单文件；选错、选到比上次旧的时重新选。不能继续时返回退出码 */
export async function chooseKitFile(last: KitBundle | undefined, dryRun: boolean, sys: Sys, io: CliIO): Promise<{ path: string; bundle: KitBundle } | number> {
  let title = "选择 kitport.json";
  for (let wrong = 0; wrong < 3; ) {
    const start = await readKitFileDir(sys);
    let path = await withBusy(io, "等待选择…", () => pickKitFile(sys, title, start));
    // 窗口弹不出来（如远程命令行），改成输入
    path ??= (await (io.ask ?? defaultAsk)("窗口没有弹出，请输入 kitport.json 的位置，回车取消：")).trim().replace(/^"(.*)"$/, "$1");
    if (path === "") {
      io.out(CANCELLED, cancelledLook(CANCELLED));
      return 0;
    }
    const bundle = await readBundle(sys, path);
    if (bundle === "newer") {
      io.err(NEWER_KIT);
      return 1;
    }
    if (!bundle) {
      wrong++;
      io.err("✗ 这不是 kp 保存的清单文件。");
      // 窗口会挡住终端，原因也写在窗口标题里
      title = "这不是 kp 保存的清单文件，请重新选择";
      continue;
    }
    // 不是同一份清单时，时间先后说明不了什么
    if (last && last.id === bundle.id && last.savedAt > bundle.savedAt) {
      const rows = [
        { name: "重新选择文件", detail: `上次用的是 ${savedTime(last)} 保存的`, use: false },
        { name: "仍然使用这份", detail: `${savedTime(bundle) || "不知道什么时候"} 保存`, use: true },
      ];
      const row = await chooseOne("这份清单比本机上次用的旧", rows, rows[0]!, "下一步", io);
      if (!row) {
        io.out(CANCELLED, cancelledLook(CANCELLED));
        return 0;
      }
      if (!row.use) {
        title = "选择 kitport.json";
        continue;
      }
    }
    if (!dryRun) await saveKitFileDir(sys, path.replace(/[\\/][^\\/]*$/, ""));
    return { path, bundle };
  }
  return 1;
}

/** kp sync 后面直接写的清单文件；用不了时说明并返回退出码 */
export async function readGivenKit(arg: string, sys: Sys, io: CliIO): Promise<{ path: string; bundle: KitBundle } | number> {
  const path = resolvePath(arg);
  const bundle = await readBundle(sys, path);
  if (typeof bundle === "object") return { path, bundle };
  if (bundle === "newer") io.err(NEWER_KIT);
  else if (await sys.exists(path)) io.err(`✗ 这不是 kp 保存的清单文件：${path}\n自己写的清单用 kp apply 安装。`);
  else io.err(`✗ 找不到文件：${path}`);
  return 1;
}

/** 收到的文件以后存在哪里：「下载」里的可能会被删掉，kp 的备份只留最近一份，都存进自己那一份；其他地方（U 盘、网盘文件夹）就在原处 */
export async function ownFile(path: string, last: string | undefined, sys: Sys): Promise<string> {
  if (!isKitBackupPath(path, sys) && !(await isDownloaded(path, sys))) return path;
  if (last !== undefined && !isGitHubRef(last) && !(await isDownloaded(last, sys)) && typeof (await readBundle(sys, last)) === "object") return last;
  const own = await kitFilePath(sys);
  // 新版 kp 存的看不懂，不能换掉：仍然用收到的那份
  return (await readBundle(sys, own)) === "newer" ? path : own;
}

export async function isDownloaded(path: string, sys: Sys): Promise<boolean> {
  const downloads = await downloadsDir(sys);
  return downloads !== undefined && path.toLowerCase().startsWith(`${downloads}\\`.toLowerCase());
}
export const FOUND_NEW = "在「下载」里找到新的清单";

/** found：kp 自己在「下载」里找到的，写明是从哪来的 */
export const tellFile = (path: string, bundle: KitBundle, io: CliIO, found?: string) => {
  const details = [savedTime(bundle) && `${savedTime(bundle)} 保存`, bundle.from && `来自 ${bundle.from}`].filter(Boolean).join("，");
  const name = path.split(/[\\/]/).at(-1)!;
  io.out(`✓ ${found ?? "已读取"} ${name}${details && `（${details}）`}`, { step: found ?? "读取清单", detail: [name, details].filter(Boolean).join("，") });
};

/** 第一次还原时自己找清单：「下载」里的文件，或已登录的 GitHub。只找到一份才算 */
export async function findOnlyKit(sys: Sys, io: CliIO): Promise<{ path: string; bundle: KitBundle } | "github" | undefined> {
  const [files, online] = await withBusy(io, "正在查找你的清单…", async () => {
    const inGitHub = async () => {
      if (!(await isGhLoggedIn(sys))) return false;
      const found = await findKitRepos(sys, {});
      return found.ok && found.repos.length > 0;
    };
    return Promise.all([findDownloadedKits(sys), inGitHub()]);
  });
  const isOne = new Set(files.map((f) => f.bundle.id)).size === 1;
  if (isOne && !online) return files[0];
  return files.length === 0 && online ? "github" : undefined;
}

/** 收到的文件和以后要用的不是同一个位置时，在那里留一份。返回以后真正用的位置 */
export async function keepKitFile(path: string, bundle: KitBundle, { own = path, twoWay }: SyncInput, sys: Sys, io: CliIO): Promise<string> {
  if (own === path) return path;
  try {
    const old = await readBundle(sys, own);
    if (old === "newer") return path;
    // 同一份清单，本机的更新时不换掉
    if (twoWay || typeof old !== "object" || old.id !== bundle.id || old.savedAt <= bundle.savedAt) {
      const backup = await replaceKitFile(sys, own, await sys.readFile(path));
      if (backup && !twoWay) io.out(`「文档」里原来的清单有这份没有的内容，已备份到 ${backup}`);
    }
    return own;
  } catch {
    // 写不进去时继续用选的那份
    return path;
  }
}
