// 存成文件的清单：文档\kitport.json，软件清单和软件设置放在一起，由用户自己传到其他电脑。
import { parse } from "yaml";
import { isDeepStrictEqual } from "node:util";
import { backupStamp, joinFor } from "./common.ts";
import { documentsDir } from "./new-vault.ts";
import { pruneBackups } from "./settings-restore.ts";
import { isObject } from "./settings.ts";
import type { Sys } from "./sys.ts";

const VERSION = 1;

export interface KitBundle {
  /** 随机编号，传到其他电脑、合并后都不变：用来分清是不是同一份清单 */
  id?: string;
  /** 保存时间（ISO 8601） */
  savedAt: string;
  /** 软件清单，可以直接交给 parseManifest */
  kit: string;
  /** 软件设置，可以直接交给 parseSettings */
  settings?: string;
}

/** kit 是 kit.yaml 的内容，settings 是 settings.json 的内容 */
export function formatBundle({ kit, settings, id }: { kit: string; settings?: string; id?: string }, now: Date = new Date()): string {
  return `${JSON.stringify({ kitport: VERSION, ...(id !== undefined && { id }), saved_at: now.toISOString(), kit: parse(kit), ...(settings !== undefined && { settings: JSON.parse(settings) }) }, null, 2)}\n`;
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
  };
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

/** 先写临时文件再替换：写到一半中断也不会损坏原来的 */
export async function writeKitFile(sys: Sys, path: string, text: string): Promise<void> {
  const temp = `${path}.kitport-tmp`;
  await sys.writeFile(temp, text);
  await sys.renameFile(temp, path);
}

/** b 里的内容 a 里都有。列表不看顺序；版本可以写成一个，也可以写成列表 */
function includes(a: unknown, b: unknown): boolean {
  if (Array.isArray(b)) return b.every((v) => includes(a, v));
  if (Array.isArray(a)) return a.some((v) => includes(v, b));
  if (isObject(b)) return isObject(a) && Object.entries(b).every(([k, v]) => Object.hasOwn(a, k) && includes(a[k], v));
  return isDeepStrictEqual(a, b);
}

/** 换掉本机自己的清单。原来的里面有新文件没有的内容时先备份，返回备份的位置；备份不成时抛出异常，不换 */
export async function replaceKitFile(sys: Sys, path: string, text: string, now?: Date): Promise<string | undefined> {
  const before = (await sys.exists(path)) ? await sys.readFile(path) : undefined;
  let backup: string | undefined;
  if (before !== undefined && before !== text) {
    const [old, next] = [parseBundle(before), parseBundle(text)];
    const content = (b: typeof old) => (typeof b === "object" ? { kit: JSON.parse(b.kit), ...(b.settings !== undefined && { settings: JSON.parse(b.settings) }) } : undefined);
    if (!old || !next || !includes(content(next), content(old))) {
      const base = `${path}.kitport-backup-${backupStamp(now)}`;
      backup = base;
      for (let n = 2; await sys.exists(backup); n++) backup = `${base}-${n}`;
      await sys.writeFile(backup, before);
      if ((await sys.readFile(backup)) !== before) throw new Error("备份没有成功");
    }
  }
  await writeKitFile(sys, path, text);
  if (backup !== undefined) await pruneBackups(sys, path, backup);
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
