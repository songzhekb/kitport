// 内部共享小工具：消除 apply / check / deps 之间的重复定义。
import { posix, resolve, win32 } from "node:path";
import { isGitHubRef } from "./manifest-reader.ts";
import { maskProxyCredentials } from "./network.ts";
import type { InstalledMiseEntry } from "./scan.ts";
import type { ExecResult, Platform, Sys } from "./sys.ts";

export function shortSource(source: string): string {
  if (isGitHubRef(source)) return source;
  return source.split(/[\\/]/).at(-1)!;
}

/** 转成绝对路径。D:\\… 在其他系统上运行测试时也认得出是绝对路径 */
export function resolvePath(path: string, base = process.cwd()): string {
  const isWindows = (p: string) => /^(?:[A-Za-z]:[\\/]|\\\\)/.test(p);
  if (isWindows(path)) return win32.normalize(path);
  return isWindows(base) ? win32.resolve(base, path) : resolve(base, path);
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
  kind: "nvm" | "fnm" | "volta" | "nodenv" | "pyenv" | "conda" | "rbenv" | "rvm" | "jenv" | "sdkman" | "goenv" | "asdf";
  label: string;
  /** 管哪个运行环境；什么都能管的（asdf）不写 */
  runtime?: string;
  markers: readonly string[];
}

export const VERSION_MANAGER_PATTERNS: readonly ManagerPattern[] = [
  { kind: "nvm", label: "nvm", runtime: "node", markers: ["/nvm4w/", "/.nvm/", "/nvm/"] },
  { kind: "fnm", label: "fnm", runtime: "node", markers: ["/fnm/", "/.fnm/"] },
  { kind: "volta", label: "Volta", runtime: "node", markers: ["/volta/", "/.volta/"] },
  { kind: "nodenv", label: "nodenv", runtime: "node", markers: ["/.nodenv/"] },
  { kind: "pyenv", label: "pyenv", runtime: "python", markers: ["/pyenv/", "/.pyenv/"] },
  { kind: "conda", label: "conda", runtime: "python", markers: ["/anaconda3/", "/miniconda3/", "/miniconda/", "/miniforge3/", "/mambaforge/"] },
  { kind: "rbenv", label: "rbenv", runtime: "ruby", markers: ["/.rbenv/"] },
  { kind: "rvm", label: "RVM", runtime: "ruby", markers: ["/.rvm/"] },
  { kind: "jenv", label: "jEnv", runtime: "java", markers: ["/.jenv/"] },
  { kind: "sdkman", label: "SDKMAN", runtime: "java", markers: ["/.sdkman/"] },
  { kind: "goenv", label: "goenv", runtime: "go", markers: ["/.goenv/"] },
  { kind: "asdf", label: "asdf", markers: ["/.asdf/"] },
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
  /** 装到这个文件夹；软件不支持时会装到默认位置，winget 不一定报错，要自己核对 */
  location?: string;
  onOutput?: (chunk: string) => void;
  env?: Record<string, string>;
  timeoutMs: number;
}

/** 微软商店的 ID：9 开头 12 位，或 XP 开头 14 位 */
export const isStoreId = (id: string) => /^(9[A-Z0-9]{11}|XP[A-Z0-9]{12})$/i.test(id);

/** 清单写明不支持 --location：0x8A150059（只剩低 8 位，见 ExecResult.exitCode） */
const UNSUPPORTED_ARGUMENT_CODE = 0x59;

/** 用 winget 安装一个软件。指定软件源：不指定时，任何一个源连不上（如公司网络挡了微软商店）都会装不上。winget 只在终端里显示下载进度，所以在伪终端里运行 */
export async function wingetInstall(sys: Sys, id: string, options: WingetInstallOptions): Promise<ExecResult> {
  const args = ["install", "--id", id, "-e", "--source", isStoreId(id) ? "msstore" : "winget", "--silent", "--accept-package-agreements", "--accept-source-agreements"];
  const execOptions = { env: options.env, timeoutMs: options.timeoutMs, pty: true, onOutput: options.onOutput };
  // 9 开头的商店软件由系统决定位置
  let location = isStoreId(id) && id.startsWith("9") ? undefined : options.location;
  const run = async (extra: string[]): Promise<ExecResult> => {
    if (location) {
      const res = await sys.exec("winget", [...args, ...extra, "--location", location], execOptions);
      if (res.timedOut || res.notFound || (res.exitCode & 0xff) !== UNSUPPORTED_ARGUMENT_CODE) return res;
      location = undefined;
    }
    return sys.exec("winget", [...args, ...extra], execOptions);
  };
  if (options.userScope) {
    const res = await run(["--scope", "user"]);
    if (wingetInstallOk(res) || res.timedOut || res.notFound) return res;
    options.onElevate?.();
  }
  return run([]);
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

/** 用户取消：winget 的 0x8A15010C（只剩低 8 位，见 ExecResult.exitCode），或安装程序自己返回的 1602 */
const CANCELLED_CODE = 0x0c;
const MSI_CANCELLED = /\b1602\b/;
/** 静默卸载时 Windows 不弹授权窗口，需要管理员权限的软件会直接失败（真机实测 7-Zip 返回 1603） */
const MSI_NEEDS_ADMIN = /\b(1603|1730)\b/;

/** winget 安装或卸载失败的原因 */
export function wingetFailure(res: ExecResult, timeoutMs: number): string {
  const ran = !res.timedOut && !res.notFound && res.exitCode !== -1;
  if (ran && ((res.exitCode & 0xff) === CANCELLED_CODE || MSI_CANCELLED.test(`${res.stdout}\n${res.stderr}`))) {
    return "已取消（没有同意管理员授权，或关掉了安装窗口）";
  }
  return failureReason(res, timeoutMs);
}

/** 用 winget 卸载一个软件：先静默；因为需要管理员权限而失败时，改用会弹出授权窗口的方式，改用前调用 onElevate */
export async function wingetUninstall(sys: Sys, id: string, options: { timeoutMs: number; onElevate?: () => void }): Promise<ExecResult> {
  const args = ["uninstall", "--id", id, "-e", "--accept-source-agreements"];
  const execOptions = { cwd: sys.homeDir, timeoutMs: options.timeoutMs };
  const res = await sys.exec("winget", [...args, "--silent"], execOptions);
  if (res.exitCode === 0 || res.timedOut || res.notFound || !MSI_NEEDS_ADMIN.test(`${res.stdout}\n${res.stderr}`)) return res;
  options.onElevate?.();
  return sys.exec("winget", args, execOptions);
}

/** winget 报错后附带的日志位置，不是失败原因 */
const WINGET_LOG_LINE = /\\DiagOutputDir\\.*\.log$/i;

/** mise 报错末尾固定的两行（版本信息、「Run with --verbose」），不是失败原因 */
const MISE_ERROR_FOOTER = /^mise ERROR (Version: |Run with --verbose)/;

/** 命令失败时取最有用的一行（winget、mise 都把原因写在最后几行），并去掉进度条/ANSI 控制码、遮住代理密码 */
export function failureReason(res: ExecResult, timeoutMs: number): string {
  if (res.timedOut) return `超过 ${Math.round(timeoutMs / 60000)} 分钟没有完成`;
  const lines = stripAnsi(`${res.stderr}\n${res.stdout}`)
    .split(/[\r\n]+/)
    .map((l) => l.trim())
    // 去掉 winget 的进度条（含「1024 KB / 14.9 MB」）、旋转字符和 mise 的固定结尾
    .filter((l) => l !== "" && !/^[-\\|/█░▒▓ ]+([\d.]+ [KMG]?B \/ [\d.]+ [KMG]?B|\d+%)?$/.test(l) && !MISE_ERROR_FOOTER.test(l) && !WINGET_LOG_LINE.test(l));
  const last = lines.at(-1);
  return maskProxyCredentials(last ? `${last.slice(0, 200)}（退出码 ${res.exitCode}）` : `退出码 ${res.exitCode}`);
}

