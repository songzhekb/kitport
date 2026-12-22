// 内部共享小工具：消除 apply / check / deps 之间的重复定义。
import { basename, posix, win32 } from "node:path";
import { isGitHubRef } from "./manifest-reader.ts";
import { maskProxyCredentials } from "./network.ts";
import type { InstalledMiseEntry } from "./scan.ts";
import type { ExecResult, Platform, Sys } from "./sys.ts";

export function shortSource(source: string): string {
  if (isGitHubRef(source)) return source;
  return basename(source);
}

/** 按目标系统的规则拼路径（不受运行测试的系统影响） */
export function joinFor(platform: Platform, ...parts: string[]): string {
  return platform === "windows" ? win32.join(...parts) : posix.join(...parts);
}

/** 备份文件名里的时间，如 20261222-093005 */
export function backupStamp(now: Date = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
}

export function platformLabel(platform: Platform): string {
  if (platform === "windows") return "Windows";
  if (platform === "macos") return "macOS";
  return "Linux";
}

export function lookupMiseEntries(
  tools: Record<string, InstalledMiseEntry[]>,
  name: string,
): InstalledMiseEntry[] {
  if (tools[name]) return tools[name]!;
  const lower = name.toLowerCase();
  for (const [k, v] of Object.entries(tools)) {
    if (k.toLowerCase() === lower) return v;
  }
  return [];
}

export interface ManagerPattern {
  kind: "nvm" | "fnm" | "volta" | "pyenv";
  label: string;
  markers: readonly string[];
}

export const VERSION_MANAGER_PATTERNS: readonly ManagerPattern[] = [
  { kind: "nvm", label: "nvm", markers: ["/nvm4w/", "/.nvm/", "/nvm/"] },
  { kind: "fnm", label: "fnm", markers: ["/fnm/", "/.fnm/"] },
  { kind: "volta", label: "Volta", markers: ["/volta/", "/.volta/"] },
  { kind: "pyenv", label: "pyenv", markers: ["/pyenv/", "/.pyenv/"] },
];

/** 从 PATH 字符串中检测本机已有的版本管理器（只提示，不改动） */
export function detectConflictingManagers(pathValue: string | undefined): string[] {
  if (!pathValue) return [];
  const lower = pathValue.replace(/\\/g, "/").toLowerCase();
  const found: string[] = [];
  for (const mgr of VERSION_MANAGER_PATTERNS) {
    if (mgr.markers.some((m) => lower.includes(m))) found.push(mgr.label);
  }
  return found;
}

/** 去掉终端控制码：颜色、光标移动（CSI），以及标题、进度信号（OSC） */
export function stripAnsi(text: string): string {
  return text.replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "").replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "");
}

export interface WingetInstallOptions {
  /** 装到当前用户，不需要管理员权限；没有这种安装包时自动改用默认方式，改用前调用 onElevate */
  userScope?: boolean;
  onElevate?: () => void;
  onOutput?: (chunk: string) => void;
  env?: Record<string, string>;
  timeoutMs: number;
}

/** 用 winget 安装一个软件。winget 只在终端里显示下载进度，所以在伪终端里运行 */
export async function wingetInstall(sys: Sys, id: string, options: WingetInstallOptions): Promise<ExecResult> {
  const args = ["install", "--id", id, "-e", "--silent", "--accept-package-agreements", "--accept-source-agreements"];
  const execOptions = { env: options.env, timeoutMs: options.timeoutMs, pty: true, onOutput: options.onOutput };
  if (options.userScope) {
    const res = await sys.exec("winget", [...args, "--scope", "user"], execOptions);
    if (wingetInstallOk(res) || res.timedOut || res.notFound) return res;
    options.onElevate?.();
  }
  return sys.exec("winget", args, execOptions);
}

/**
 * winget install 是否成功。软件其实已经装好时（如扫描失败，误列为「要安装」）winget 返回非 0，也算成功：
 * 0x8A15002B 没有可用的更新、0x8A150061 已经安装。退出码只剩低 8 位（见 ExecResult.exitCode），所以比较低 8 位。
 */
export function wingetInstallOk(res: ExecResult): boolean {
  if (res.exitCode === 0) return true;
  if (res.timedOut || res.notFound || res.exitCode === -1) return false;
  const low = res.exitCode & 0xff;
  return low === 0x2b || low === 0x61;
}

/** mise 报错末尾固定的两行（版本信息、「Run with --verbose」），不是失败原因 */
const MISE_ERROR_FOOTER = /^mise ERROR (Version: |Run with --verbose)/;

/** 命令失败时取最有用的一行（winget、mise 都把原因写在最后几行），并去掉进度条/ANSI 控制码、遮住代理密码 */
export function failureReason(res: ExecResult, timeoutMs: number): string {
  if (res.timedOut) return `超过 ${Math.round(timeoutMs / 60000)} 分钟没有完成`;
  const lines = stripAnsi(`${res.stderr}\n${res.stdout}`)
    .split(/[\r\n]+/)
    .map((l) => l.trim())
    // 去掉 winget 的进度条（含「1024 KB / 14.9 MB」）、旋转字符和 mise 的固定结尾
    .filter((l) => l !== "" && !/^[-\\|/█░▒▓ ]+([\d.]+ [KMG]?B \/ [\d.]+ [KMG]?B|\d+%)?$/.test(l) && !MISE_ERROR_FOOTER.test(l));
  const last = lines.at(-1);
  return maskProxyCredentials(last ? `${last.slice(0, 200)}（退出码 ${res.exitCode}）` : `退出码 ${res.exitCode}`);
}

