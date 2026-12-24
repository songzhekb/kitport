// 清单可以存到的地方：文件或 GitHub 仓库，和上次同步的记录。
import {
  addVersion,
  bundlePlace,
  createKitRepo,
  currentAccount,
  DEFAULT_KIT_REPO_NAME,
  documentsDir,
  formatBundle,
  formatGitHubCheckResult,
  inspectRepo,
  isGitHubRef,
  kitFilePath,
  knownVersions,
  parseBundle,
  parseManifest,
  readBundle,
  readInitChoices,
  readLastManifest,
  readSyncedKit,
  saveKitFiles,
  settingsSyncedWith,
  writeKitFile,
  type KitBundle,
  type KitFile,
  type KitVersion,
  type Manifest,
  type StoredAppSettings,
  type SyncedKit,
  type Sys,
} from "@kitport/core";
import { ensureGitHubReachable, setUpGitHubAccess, type NetCheckMemo } from "./github-access.ts";
import { defaultAsk, withBusy, type CliIO } from "./io.ts";
import type { KitText } from "./local-kit.ts";
import type { Choices } from "./scan-view.ts";

/** 上次本机和这份清单同步时的记录；没有时按第一次处理 */
interface SyncRecord {
  base?: Manifest;
  /** 其中本机存进去的 */
  prior?: Manifest;
  /** 见 MergeOptions.known */
  known?: Manifest;
  failed?: string[];
  gone?: string[];
  /** 本机运行过 kp sync */
  synced?: boolean;
  settings?: StoredAppSettings[];
  /** 本机存过哪些软件的设置 */
  priorSettings: string[];
  /** 见 SyncedKit.later */
  later?: string[];
}

/** ref 是清单地址；syncedAs 见 SyncedKit.place */
async function readSyncRecord(sys: Sys, ref: string, syncedAs = ref): Promise<SyncRecord> {
  const synced = await readSyncedKit(sys, syncedAs);
  const sameKit = synced !== undefined || (await readLastManifest(sys))?.toLowerCase() === ref.toLowerCase();
  return { ...recordOf(synced, await readInitChoices(sys)), ...(sameKit && { settings: await settingsSyncedWith(sys, syncedAs) }) };
}

export function recordOf(synced: SyncedKit | undefined, saved: Choices | undefined): SyncRecord {
  const parse = (text: string | undefined) => (text === undefined ? undefined : parseManifest(text, "清单").manifest);
  // 不记得选过什么时，没勾选不能当成用户取消的
  const prior = saved && parse(synced?.mine);
  return {
    base: parse(synced?.kit),
    prior,
    failed: synced?.failed,
    gone: synced?.gone,
    synced: synced?.synced,
    later: synced?.later,
    priorSettings: prior ? Object.keys(saved!).flatMap((id) => (id.startsWith("settings:") && saved![id] ? [id.slice("settings:".length)] : [])) : [],
  };
}

/** 清单可以存到的地方；file、settings 是那里已有的内容 */
export interface SaveTarget {
  place: "file" | "github";
  /** 见 SyncedKit.place */
  syncedAs: string;
  /** 给用户看的位置 */
  label: string;
  /** 以后 kp check 等用的清单地址 */
  ref: string;
  /** 选项里显示的名称；还没有存过时没有 */
  name?: string;
  file?: KitFile;
  settings?: KitFile;
  record: SyncRecord;
  /** 文件方式：本机存过、读过的版本；存好以后加上新的 */
  versions?: KitVersion[];
  /** 失败时返回原因 */
  save: (next: KitText) => Promise<string | undefined>;
}

/** 找一个能用的仓库名，从 start 开始：被占用或公开时让用户换一个。取消或出错时返回 undefined */
export async function chooseRepo(login: string, start: string, proxyUrl: string | undefined, sys: Sys, io: CliIO) {
  for (let name = start; ; ) {
    const fullName = `${login}/${name}`;
    const res = await withBusy(io, "正在查看 GitHub 上的仓库…", () => inspectRepo(sys, fullName, { proxyUrl }));
    if (!res.ok && res.reason !== "bad-name") {
      io.err(`✗ ${res.message}`);
      return undefined;
    }
    if (res.ok && (res.info.status === "missing" || res.info.status === "kitport")) {
      return { name, fullName, exists: res.info.status === "kitport", ...(res.info.status === "kitport" && { file: res.info.file, settings: res.info.settings }) };
    }
    io.out(!res.ok ? res.message : res.info.status === "public" ? `${fullName} 已经存在，而且是公开的，不能用来保存清单。` : `${fullName} 已经存在，而且不是 kitport 的仓库。`);
    name = (await (io.ask ?? defaultAsk)("换一个仓库名（回车取消）：")).trim();
    if (!name) return undefined;
  }
}

/** 用户文件夹很长，「文档」里的写成「文档\\kitport.json」 */
export async function shortPath(path: string, sys: Sys): Promise<string> {
  const documents = await documentsDir(sys);
  return documents !== undefined && path.startsWith(`${documents}\\`) ? `文档${path.slice(documents.length)}` : path;
}

export async function fileTarget(last: string | undefined, sys: Sys): Promise<SaveTarget | { error: string }> {
  const used = last !== undefined && !isGitHubRef(last) && (await readBundle(sys, last)) !== undefined;
  const path = used ? last : await kitFilePath(sys);
  const label = await shortPath(path, sys);
  const old = await readBundle(sys, path);
  if (old === "newer") return { error: `${label} 是新版 kp 保存的，运行 kp update 升级后再试。` };
  const synced = old && (await readSyncedKit(sys, bundlePlace(old)));
  return { ...(await fileTargetAt(path, old, old && addVersion(synced?.versions, old), sys)), record: await readSyncRecord(sys, path, old && bundlePlace(old)) };
}

/** old 是那里现在的内容；versions 是本机知道的版本，包括 old */
export async function fileTargetAt(path: string, old: KitBundle | undefined, versions: KitVersion[] | undefined, sys: Sys, write: (sys: Sys, path: string, text: string) => Promise<unknown> = writeKitFile): Promise<SaveTarget> {
  const label = await shortPath(path, sys);
  const id = old?.id ?? crypto.randomUUID();
  const target: SaveTarget = {
    place: "file",
    syncedAs: bundlePlace({ id, savedAt: "", kit: "" }),
    label,
    ref: path,
    ...(old && { name: label, file: { text: old.kit, sha: "" } }),
    ...(old?.settings !== undefined && { settings: { text: old.settings, sha: "" } }),
    record: { priorSettings: [] },
    versions,
    save: async (next) => {
      const text = formatBundle({ ...next, id, from: sys.env("COMPUTERNAME"), history: knownVersions(versions) });
      try {
        await write(sys, path, text);
      } catch {
        return `写不进 ${label}，文件可能正在使用，或没有权限。`;
      }
      target.versions = addVersion(versions, parseBundle(text) as KitBundle);
      return undefined;
    },
  };
  return target;
}

/** 登录并找到要存的仓库；不能继续时返回退出码，原因已经说明 */
export async function gitHubTarget(lastRepo: string | undefined, memo: NetCheckMemo, sys: Sys, io: CliIO): Promise<SaveTarget | number> {
  if (!(await withBusy(io, "正在检查网络…", () => ensureGitHubReachable(sys, memo, false)))) {
    io.err(formatGitHubCheckResult(memo.failure!, "kp sync"));
    return 1;
  }
  const exitCode = await setUpGitHubAccess("kp sync", "保存到 GitHub 要登录", false, memo, sys, io);
  if (exitCode !== undefined) return exitCode;
  const { proxyUrl } = memo;
  const account = await currentAccount(sys, { proxyUrl });
  if (!account.ok) {
    io.err(`✗ ${account.message}`);
    return 1;
  }
  // 上次可能换过仓库名
  const [owner, name] = lastRepo?.split("/") ?? [];
  const start = name !== undefined && owner!.toLowerCase() === account.login.toLowerCase() ? name : DEFAULT_KIT_REPO_NAME;
  const repo = await chooseRepo(account.login, start, proxyUrl, sys, io);
  if (!repo) return 1;
  return repoTarget(repo, proxyUrl, sys, () => createKitRepo(sys, { name: repo.name, proxyUrl }));
}

/** create：保存前先建好仓库；已经有的不用 */
export async function repoTarget({ fullName, file, settings }: { fullName: string; file?: KitFile; settings?: KitFile }, proxyUrl: string | undefined, sys: Sys, create?: () => ReturnType<typeof createKitRepo>): Promise<SaveTarget> {
  return {
    place: "github",
    syncedAs: `github:${fullName}`,
    label: `https://github.com/${fullName}`,
    ref: `github:${fullName}`,
    name: fullName,
    file,
    settings,
    record: await readSyncRecord(sys, `github:${fullName}`),
    save: async (next) => {
      const created = await create?.();
      if (created && !created.ok) return created.message;
      // 带上确认时看到的那一版：之后被别处改过就不会覆盖
      const saved = await saveKitFiles(sys, created?.repo.fullName ?? fullName, next, { expected: { kit: file?.sha, settings: settings?.sha }, proxyUrl });
      return saved.ok ? undefined : saved.message;
    },
  };
}
