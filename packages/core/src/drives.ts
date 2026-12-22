// 软件装到哪里：列出本机的固定硬盘，检查用户选的位置（只读）。
import { win32 } from "node:path";
import type { Sys } from "./sys.ts";

export interface Drive {
  /** 如 D: */
  name: string;
  freeBytes: number;
  /** Windows 所在的盘 */
  system: boolean;
}

/**
 * 只列电脑内置的硬盘。DriveType 3 里还混着外接硬盘和挂载成盘符的网盘（如 Google Drive），
 * 所以要能对应到真实的磁盘，而且不是 USB 等外接方式。查这个要好几秒，只有一块盘时不查；查不出来时报错，不猜。
 */
export const LIST_DRIVES_PS = [
  "$ErrorActionPreference = 'Stop'",
  "$d = @(Get-CimInstance Win32_LogicalDisk -Filter 'DriveType=3' | Where-Object { $_.FreeSpace })",
  "if ($d.Count -gt 1) { $in = @(Get-Partition | Where-Object { $_.DriveLetter -and ($_ | Get-Disk).BusType -notin 'USB', 'SD', 'MMC', '1394', 'iSCSI' } | ForEach-Object { \"$($_.DriveLetter):\" }); $d = @($d | Where-Object { $_.DeviceID -eq $env:SystemDrive -or $in -contains $_.DeviceID }) }",
  "$d | ForEach-Object { '{0} {1}' -f $_.DeviceID, $_.FreeSpace }",
].join("; ");

/** 查不出来时返回空，按只有系统盘处理 */
export async function listDrives(sys: Sys): Promise<Drive[]> {
  if (sys.platform !== "windows") return [];
  const res = await sys.exec("powershell", ["-NoProfile", "-NonInteractive", "-Command", LIST_DRIVES_PS], { timeoutMs: 30000 });
  if (res.exitCode !== 0) return [];
  const system = systemDrive(sys);
  return [...res.stdout.matchAll(/^([A-Z]:) (\d+)\s*$/gim)].map(([, name, free]) => ({ name: name!.toUpperCase(), freeBytes: Number(free), system: name!.toUpperCase() === system }));
}

/** 放软件的文件夹。dir 是用户选的盘符（如 D:）或文件夹（如 D:\Tools）：每个软件一个子文件夹 */
export const appsRoot = (dir: string): string => `${dir}\\Apps`;

/** 放开发环境的文件夹。留着 mise 这一层：用户可能自己就有 Dev 文件夹；kp check 也靠它认出是谁装的 */
export const devRoot = (dir: string): string => `${dir}\\Dev\\mise`;

export const systemDrive = (sys: Sys): string => (sys.env("SystemDrive") ?? "C:").toUpperCase();

/** 看懂用户写的位置；不能用时返回给用户看的原因 */
export function parseInstallDir(text: string, sys: Sys): { dir: string } | { error: string } {
  const drive = /^([a-z]):?[\\/]*$/i.exec(text.trim())?.[1];
  if (drive) return { dir: `${drive.toUpperCase()}:` };
  if (!/^[a-z]:[\\/]/i.test(text.trim())) return { error: "请写完整的位置，如 D:\\Tools" };
  const path = win32.normalize(text.trim()).replace(/\\+$/, "");
  const dir = path[0]!.toUpperCase() + path.slice(1);
  if (dir.length === 2) return { dir };
  // 分号会把 PATH 截成两段；有些开发工具遇到空格会出错
  if (/[\s;,<>"|?*:%\x00-\x1f]/.test(dir.slice(2)) || /\.(\\|$)/.test(dir)) return { error: "文件夹名里不能有空格和特殊符号" };
  const inside = (parent: string | undefined) => parent !== undefined && `${dir}\\`.toLowerCase().startsWith(`${win32.normalize(parent).replace(/\\+$/, "")}\\`.toLowerCase());
  if (["SystemRoot", "ProgramFiles", "ProgramFiles(x86)", "ProgramData"].some((n) => inside(sys.env(n)))) return { error: "不能放在系统文件夹里" };
  if (inside(sys.env("OneDrive"))) return { error: "不能放在 OneDrive 里，会一直上传" };
  return { dir };
}

/** 这个位置的盘能不能用：要是电脑内置的硬盘。drives 为空表示没查出来，只看盘在不在 */
export async function checkDrive(dir: string, drives: Drive[], sys: Sys): Promise<string | undefined> {
  const name = dir.slice(0, 2);
  if (!(await sys.exists(`${name}\\`))) return `找不到 ${name} 盘`;
  return drives.length > 0 && !drives.some((d) => d.name === name) ? `${name} 不是电脑内置的硬盘` : undefined;
}
