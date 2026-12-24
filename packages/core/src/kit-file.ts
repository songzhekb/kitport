// 存成文件的清单：文档\kitport.json，软件清单和软件设置放在一起，由用户自己传到其他电脑。
import { parse } from "yaml";
import { isDeepStrictEqual } from "node:util";
import { backupStamp, joinFor } from "./common.ts";
import { expandWindowsEnv } from "./deps.ts";
import { documentsDir } from "./new-vault.ts";
import { cachedExec } from "./scan-cache.ts";
import { parseSettings, type StoredAppSettings } from "./settings-file.ts";
import { baseName, isObject } from "./settings.ts";
import type { Sys } from "./sys.ts";

const VERSION = 1;
/** 文件里最多写多少个以前的版本 */
const MAX_HISTORY = 50;

export interface KitBundle {
  /** 随机编号，传到其他电脑、合并后都不变：用来分清是不是同一份清单 */
  id?: string;
  /** 保存时间（ISO 8601） */
  savedAt: string;
  /** 软件清单，可以直接交给 parseManifest */
  kit: string;
  /** 软件设置，可以直接交给 parseSettings */
  settings?: string;
  /** 在哪台电脑上保存的 */
  from?: string;
  /** 这份内容包含了哪些以前的版本：各版本的 savedAt，新的在前，不含自己。0.3.5 及以前存的没有 */
  history?: string[];
}

/** kit 是 kit.yaml 的内容，settings 是 settings.json 的内容，history 用 knownVersions 得到 */
export function formatBundle({ kit, settings, id, from, history }: Omit<KitBundle, "savedAt">, now: Date = new Date()): string {
  const savedAt = now.toISOString();
  const bundle = {
    kitport: VERSION,
    ...(id !== undefined && { id }),
    saved_at: savedAt,
    ...(from !== undefined && { from }),
    kit: parse(kit),
    ...(settings !== undefined && { settings: JSON.parse(settings) }),
    // 空的也写：表示不知道别的版本，和旧版 kp 存的不一样
    ...(history !== undefined && { history: [...new Set(history)].filter((v) => v !== savedAt).slice(0, MAX_HISTORY) }),
  };
  return `${JSON.stringify(bundle, null, 2)}\n`;
}

/** 不是 kp 存的清单文件时为 undefined；newer 表示是更新版本的 kp 存的 */
export function parseBundle(text: string): KitBundle | "newer" | undefined {
  let data: unknown;
  try {
    data = JSON.parse(text.replace(/^\uFEFF/, ""));
  } catch {
    return undefined;
  }
  if (!isObject(data) || typeof data.kitport !== "number") return undefined;
  // 新版的格式可能不一样，先看版本
  if (data.kitport > VERSION) return "newer";
  if (!isObject(data.kit)) return undefined;
  return {
    ...(typeof data.id === "string" && { id: data.id }),
    savedAt: typeof data.saved_at === "string" ? data.saved_at : "",
    kit: JSON.stringify(data.kit, null, 2),
    ...(isObject(data.settings) && { settings: JSON.stringify(data.settings, null, 2) }),
    // 会显示在终端里：带控制字符的不要
    ...(typeof data.from === "string" && /^[^\x00-\x1f\x7f-\x9f]{1,64}$/.test(data.from) && { from: data.from }),
    ...(Array.isArray(data.history) && { history: data.history.filter((v) => typeof v === "string") }),
  };
}

/** 本机存过或读过的一个版本 */
export interface KitVersion {
  savedAt: string;
  /** 可以交给 parseManifest */
  kit: string;
  settings?: StoredAppSettings[];
  /** 到这个版本为止，本机知道的更早的版本。只有最新的一个有 */
  history?: string[];
}

/** 只留最近几个版本的内容；更早的只记 savedAt，用来认出「下载」里很久以前的文件 */
export const MAX_VERSIONS = 10;
const MAX_KNOWN = 1000;

/** 本机知道的全部版本，新的在前。保存时写进文件的 history */
export const knownVersions = (versions: KitVersion[] = []): string[] => [...new Set([...versions.map((v) => v.savedAt), ...versions.flatMap((v) => v.history ?? [])])];

/** 本机刚存好或读完一份：放到最前面。对方知道的版本，本机以后也算知道 */
export function addVersion(versions: KitVersion[] = [], { savedAt, kit, settings, history = [] }: KitBundle): KitVersion[] {
  const stored = settings === undefined ? undefined : parseSettings(settings);
  const known = new Set([...versions.map((v) => v.savedAt), ...history, ...knownVersions(versions)]);
  known.delete(savedAt);
  const older = versions.filter((v) => v.savedAt !== savedAt).map(({ history: _, ...v }) => v);
  return [{ savedAt, kit, ...(stored && { settings: stored }), history: [...known].slice(0, MAX_KNOWN) }, ...older].slice(0, MAX_VERSIONS);
}

/**
 * 收到的文件和本机的记录比。isNew：里面有本机没见过的版本；base：两边都知道的最新版本，用来看出后来是哪边改的，没有时为空。
 * 两台电脑可能各自存过、还没互传，时钟也可能不准，所以看版本记录，不比时间；旧版 kp 存的没有记录，只能比时间。
 */
export function compareBundle(bundle: KitBundle, versions: KitVersion[] = []): { isNew: boolean; base?: KitVersion } {
  const { savedAt, history } = bundle;
  const seen = knownVersions(versions).includes(savedAt);
  const base =
    versions.find((v) => v.savedAt === savedAt) ??
    // 比本机的旧时用那时的版本：本机后来加的不能当成别处删掉的
    versions.find((v) => (history ? history.includes(v.savedAt) : v.savedAt <= savedAt));
  const isNew = !seen && (history !== undefined || versions.length === 0 || savedAt > versions[0]!.savedAt);
  return { isNew, ...(base && { base }) };
}

/** 记录同步情况时用的位置，见 SyncedKit.place */
export const bundlePlace = ({ id }: KitBundle): string => (id === undefined ? "file" : `file:${id}`);

export async function readBundle(sys: Sys, path: string): Promise<KitBundle | "newer" | undefined> {
  return parseBundle(await sys.readFile(path).catch(() => ""));
}

/** 本机的清单文件放在哪：文档\kitport.json；已有别的同名文件时加编号，不覆盖它 */
export async function kitFilePath(sys: Sys): Promise<string> {
  const parent = (await documentsDir(sys)) ?? sys.homeDir;
  for (let n = 1; ; n++) {
    const path = joinFor(sys.platform, parent, `kitport${n === 1 ? "" : n}.json`);
    if (!(await sys.exists(path)) || (await readBundle(sys, path)) !== undefined) return path;
  }
}

/** 文件夹被移走时，新位置写在这里 */
const SHELL_FOLDERS = "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\User Shell Folders";
const DOWNLOADS_ID = "{374DE290-123F-4565-9164-39C4925E467B}";
const DOWNLOADS_PS = "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; (New-Object -ComObject Shell.Application).Namespace('shell:Downloads').Self.Path";
const isWindowsPath = (path: string) => /^([A-Z]:\\|\\\\)/i.test(path);

/** 「下载」文件夹的实际位置；找不到时为 undefined。macOS 读「下载」会弹窗要权限，不找 */
export async function downloadsDir(sys: Sys): Promise<string | undefined> {
  if (sys.platform !== "windows") return undefined;
  // 先查注册表，比 PowerShell 快得多。reg 输出的中文会乱码，有中文时才用 PowerShell
  const value = await sys.readRegistryValue(SHELL_FOLDERS, DOWNLOADS_ID);
  if (typeof value === "string" && /^[\x20-\x7e]+$/.test(value)) {
    const path = expandWindowsEnv(value, (name) => sys.env(name) ?? (/^userprofile$/i.test(name) ? sys.homeDir : undefined));
    if (isWindowsPath(path) && !path.includes("%")) return path;
  }
  const res = await cachedExec(sys, "powershell", ["-NoProfile", "-NonInteractive", "-Command", DOWNLOADS_PS], { timeoutMs: 15000 });
  const path = res.stdout.replace(/^\uFEFF/, "").trim();
  return res.exitCode === 0 && isWindowsPath(path) ? path : undefined;
}

export interface FoundKit {
  path: string;
  bundle: KitBundle;
}

/** kp 用的文件名，和重复下载时浏览器、微信加的编号：kitport.json、kitport2.json、kitport (1).json、kitport(1).json */
const KIT_NAME = /^kitport\d*( ?\(\d+\))?\.json$/i;

async function readKit(sys: Sys, path: string): Promise<FoundKit[]> {
  const bundle = await readBundle(sys, path);
  return typeof bundle === "object" ? [{ path, bundle }] : [];
}

/** 「下载」里 kp 存的清单，保存时间新的在前；文件名不符的不读 */
export async function findDownloadedKits(sys: Sys): Promise<FoundKit[]> {
  const dir = await downloadsDir(sys);
  const names = dir === undefined ? [] : (await sys.readDir(dir).catch(() => [])).filter((name) => KIT_NAME.test(name));
  const found = await Promise.all(names.map((name) => readKit(sys, joinFor(sys.platform, dir!, name))));
  return found.flat().sort((a, b) => (a.bundle.savedAt < b.bundle.savedAt ? 1 : a.bundle.savedAt > b.bundle.savedAt ? -1 : 0));
}

/** 断开的网络盘可能很久才有回应 */
const DRIVE_TIMEOUT_MS = 2000;

/** U 盘的盘符会变：在其他盘的相同位置找。不用 listDrives：它不列 U 盘，而且慢 */
async function findOnOtherDrives(sys: Sys, path: string): Promise<FoundKit[]> {
  if (sys.platform !== "windows" || !/^[A-Z]:\\/i.test(path)) return [];
  const letters = [..."CDEFGHIJKLMNOPQRSTUVWXYZ"].filter((l) => l !== path[0]!.toUpperCase());
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<FoundKit[]>((done) => (timer = setTimeout(() => done([]), DRIVE_TIMEOUT_MS)));
  const found = await Promise.all(letters.map((l) => Promise.race([readKit(sys, `${l}${path.slice(1)}`), timeout])));
  clearTimeout(timer);
  return found.flat();
}

/** 编号是 id 的清单：先是上次的位置（不在了就看其他盘的相同位置），再是「下载」里的。没有编号的旧清单认不准，只看上次的位置 */
export async function findKitFiles(sys: Sys, last: string, id: string | undefined): Promise<FoundKit[]> {
  const isSame = ({ bundle }: FoundKit) => bundle.id === id;
  const atLast = (await readKit(sys, last)).filter(isSame);
  if (id === undefined) return atLast;
  const [moved, downloaded] = await Promise.all([atLast.length > 0 ? [] : findOnOtherDrives(sys, last), findDownloadedKits(sys)]);
  const placed = [...atLast, ...moved.filter(isSame)];
  return [...placed, ...downloaded.filter((d) => isSame(d) && !placed.some((p) => p.path.toLowerCase() === d.path.toLowerCase()))];
}

/** 网盘默认的文件夹名 */
const CLOUD_FOLDERS: [name: string, folder: RegExp][] = [
  ["OneDrive", /^OneDrive( - .+)?$/i],
  ["Dropbox", /^Dropbox( \(.+\))?$/i],
  ["Google Drive", /^(Google Drive|My Drive|Shared drives|我的云端硬盘|共享云端硬盘)$/i],
  ["坚果云", /^(Nutstore|我的坚果云|坚果云)$/i],
  ["iCloud", /^iCloudDrive$/i],
];

/** 在会自动同步的网盘文件夹里时返回网盘名称；只认默认的文件夹名，OneDrive 换了位置也认得 */
export function cloudFolder(sys: Sys, path: string): string | undefined {
  const inside = (dir: string | undefined) => dir !== undefined && dir !== "" && path.toLowerCase().startsWith(`${dir.replace(/[\\/]+$/, "")}\\`.toLowerCase());
  if (["OneDrive", "OneDriveConsumer", "OneDriveCommercial"].some((name) => inside(sys.env(name)))) return "OneDrive";
  const folders = path.split(/[\\/]/).slice(0, -1);
  return CLOUD_FOLDERS.find(([, folder]) => folders.some((f) => folder.test(f)))?.[0];
}

/** 先写临时文件再替换：写到一半中断也不会损坏原来的 */
export async function writeKitFile(sys: Sys, path: string, text: string): Promise<void> {
  const temp = `${path}.kitport-tmp`;
  try {
    await sys.writeFile(temp, text);
    await sys.renameFile(temp, path);
  } catch (e) {
    await sys.removeFile(temp).catch(() => {});
    throw e;
  }
}

/** b 里的内容 a 里都有。列表不看顺序；版本可以写成一个，也可以写成列表 */
function includes(a: unknown, b: unknown): boolean {
  if (Array.isArray(b)) return b.every((v) => includes(a, v));
  if (Array.isArray(a)) return a.some((v) => includes(v, b));
  if (isObject(b)) return isObject(a) && Object.entries(b).every(([k, v]) => Object.hasOwn(a, k) && includes(a[k], v));
  return isDeepStrictEqual(a, b);
}

/** 清单的备份：~/.kitport/backups/kitport-20261224-093005.json，同一秒内的加编号 */
const BACKUP_NAME = /^kitport-(\d{8}-\d{6})(?:-(\d+))?\.json$/;
/** 0.4.4 及以前的备份放在清单旁边，文件名是清单的名字加上这个 */
const OLD_BACKUP_SUFFIX = /\.kitport-backup-(\d{8}-\d{6})(?:-(\d+))?$/;

export const isKitBackup = (name: string): boolean => BACKUP_NAME.test(name);

const backupDir = (sys: Sys) => joinFor(sys.platform, sys.homeDir, ".kitport", "backups");

/** 是不是 kp 自己留的那份清单备份 */
export const isKitBackupPath = (path: string, sys: Sys): boolean =>
  isKitBackup(baseName(path)) && path.replaceAll("/", "\\").toLowerCase() === joinFor(sys.platform, backupDir(sys), baseName(path)).replaceAll("/", "\\").toLowerCase();

/** 写好并核对后返回位置；不成时抛出异常，不留下写了一半的 */
async function saveBackup(sys: Sys, text: string, stamp: string): Promise<string> {
  // 不是 UTF-8 的，读成文字时已经丢了内容
  if (text.includes("\uFFFD")) throw new Error("读不了原来的内容，没有备份");
  const at = (n: number) => joinFor(sys.platform, backupDir(sys), `kitport-${stamp}${n === 1 ? "" : `-${n}`}.json`);
  let n = 1;
  while (await sys.exists(at(n))) n++;
  const file = at(n);
  try {
    await writeKitFile(sys, file, text);
    if ((await sys.readFile(file)) !== text) throw new Error("备份没有成功");
  } catch (e) {
    await sys.removeFile(file).catch(() => {});
    throw e;
  }
  return file;
}

/**
 * 清单的备份只留 1 份：留 keep，没给时留最新的。path 是清单的位置，以前留在它旁边的备份也算，要留的是那里的就挪到 ~/.kitport/backups。
 * 没有要处理的时只列两个文件夹；不抛异常，处理不了的下次再试。
 */
export async function tidyKitBackups(sys: Sys, path: string, keep?: string): Promise<void> {
  try {
    const kitName = baseName(path);
    const kitDir = path.slice(0, path.length - kitName.length);
    const list = (dir: string) => sys.readDir(dir).catch(() => [] as string[]);
    const [ownNames, besideNames] = await Promise.all([list(backupDir(sys)), list(kitDir)]);
    const own = ownNames.flatMap((name) => {
      const [, stamp, n = "1"] = BACKUP_NAME.exec(name) ?? [];
      const file = joinFor(sys.platform, backupDir(sys), name);
      // 用户直接拿备份当清单用时，不能当成备份删掉
      return stamp === undefined || file.toLowerCase() === path.toLowerCase() ? [] : [{ file, stamp, n: Number(n), old: false }];
    });
    const beside = besideNames.flatMap((name) => {
      const [suffix, stamp, n = "1"] = OLD_BACKUP_SUFFIX.exec(name) ?? [];
      const of = suffix === undefined ? "" : name.slice(0, -suffix.length);
      return stamp === undefined || !(KIT_NAME.test(of) || of.toLowerCase() === kitName.toLowerCase()) ? [] : [{ file: `${kitDir}${name}`, stamp, n: Number(n), old: true }];
    });
    if (beside.length === 0 && own.length <= 1) return;

    const found: ((typeof own)[number] & { text: string })[] = [];
    for (const b of [...own, ...beside]) {
      if (await sys.isLink(b.file)) continue;
      // 读不了的可能是文件夹，不碰
      const text = await sys.readFile(b.file).catch(() => undefined);
      if (text === undefined || (b.old && (text.includes("\uFFFD") || typeof parseBundle(text) !== "object"))) continue;
      found.push({ ...b, text });
    }
    // 时间一样时留已经挪过去的
    found.sort((a, b) => (a.stamp !== b.stamp ? (a.stamp < b.stamp ? 1 : -1) : Number(a.old) - Number(b.old) || b.n - a.n));
    const latest = found[0];
    if (!latest) return;
    // 先挪好再删；挪不成时一份都不删
    const kept = keep ?? (latest.old ? await saveBackup(sys, latest.text, latest.stamp) : latest.file);
    for (const { file } of found) if (file !== kept) await sys.removeFile(file).catch(() => {});
  } catch {
    // 挪不动：下次再试
  }
}

/** 换掉本机自己的清单。原来的里面有新文件没有的内容时先备份，返回备份的位置；备份不成时抛出异常，不换 */
export async function replaceKitFile(sys: Sys, path: string, text: string, now?: Date): Promise<string | undefined> {
  const before = (await sys.exists(path)) ? await sys.readFile(path) : undefined;
  let backup: string | undefined;
  if (before !== undefined && before !== text) {
    const [old, next] = [parseBundle(before), parseBundle(text)];
    const content = (b: typeof old) => (typeof b === "object" ? { kit: JSON.parse(b.kit), ...(b.settings !== undefined && { settings: JSON.parse(b.settings) }) } : undefined);
    if (!old || !next || !includes(content(next), content(old))) backup = await saveBackup(sys, before, backupStamp(now));
  }
  try {
    await writeKitFile(sys, path, text);
  } catch (e) {
    // 没换成，原来的还在：这份备份不用留，免得以后把上一份挤掉
    if (backup !== undefined && (await sys.readFile(path).catch(() => undefined)) === before) await sys.removeFile(backup).catch(() => {});
    throw e;
  }
  await tidyKitBackups(sys, path, backup);
  return backup;
}

/** 弹窗选文件；没给位置时打开「下载」 */
const PICK_FILE_PS = [
  "$ErrorActionPreference = 'Stop'",
  "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8",
  "if (-not [Environment]::UserInteractive) { exit 1 }",
  "Add-Type -AssemblyName System.Windows.Forms",
  "$start = $env:KITPORT_PICK_START",
  "if (-not $start) { $start = (New-Object -ComObject Shell.Application).Namespace('shell:Downloads').Self.Path }",
  "$form = New-Object System.Windows.Forms.Form -Property @{ TopMost = $true }",
  "$dialog = New-Object System.Windows.Forms.OpenFileDialog -Property @{ Title = $env:KITPORT_PICK_TITLE; InitialDirectory = $start; Filter = 'kitport.json|*.json'; CheckFileExists = $true }",
  "if ($dialog.ShowDialog($form) -eq 'OK') { $dialog.FileName }",
].join("\n");

/** 返回选好的文件；取消时为空字符串；窗口弹不出来时（如远程命令行）为 undefined */
export async function pickKitFile(sys: Sys, title: string, start = ""): Promise<string | undefined> {
  if (sys.platform !== "windows" || sys.env("SSH_CONNECTION")) return undefined;
  const res = await sys.exec("powershell", ["-NoProfile", "-STA", "-Command", PICK_FILE_PS], { env: { KITPORT_PICK_TITLE: title, KITPORT_PICK_START: start } });
  return res.exitCode === 0 ? res.stdout.replace(/^\uFEFF/, "").trim() : undefined;
}
