// kp update：把 ~/.kitport/lib/kp.js 换成最新发布的版本（说明见 docs/install.md）。
// 只替换 kp.js；新版本要换 Bun 运行时时不在运行中替换（Windows 上正在运行的 bun.exe 不能覆盖），提示重新运行安装命令。
import { createHash } from "node:crypto";
import { posix, win32 } from "node:path";
import { detectProxy, maskProxyCredentials } from "./network.ts";
import type { UpdateCheck } from "./state.ts";
import type { Platform, Sys } from "./sys.ts";

export const DEFAULT_DOWNLOAD_BASE = "https://github.com/songzhekb/kitport/releases/latest/download";

export const INSTALL_COMMAND: Record<Platform, string> = {
  windows: "irm https://kitport.kelvoid.com/install.ps1 | iex",
  macos: "curl -fsSL https://kitport.kelvoid.com/install.sh | sh",
  linux: "curl -fsSL https://kitport.kelvoid.com/install.sh | sh",
};

export interface SelfUpdateOptions {
  /** 正在运行的 kp 版本 */
  currentVersion: string;
  /** 正在运行的 Bun 版本 */
  runtimeVersion: string;
  /** 正在运行的 kp.js 的路径（process.argv[1]） */
  scriptPath: string;
  downloadBase?: string;
  proxyUrl?: string;
  onProgress?: (line: string) => void;
}

export type SelfUpdateResult =
  | { kind: "not-installed"; scriptPath: string }
  | { kind: "up-to-date"; version: string }
  | { kind: "needs-runtime"; from: string; to: string; bun: string }
  | { kind: "updated"; from: string; to: string; path: string }
  | { kind: "error"; message: string };

/** 比较版本号（只比数字部分）：a 比 b 新返回正数 */
export function compareVersions(a: string, b: string): number {
  const pa = a.split(/[.+-]/).map((x) => Number.parseInt(x, 10) || 0);
  const pb = b.split(/[.+-]/).map((x) => Number.parseInt(x, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
}

/** 从 SHASUMS256.txt 里找某个文件的哈希 */
export function findSha256(sums: string, name: string): string | undefined {
  for (const line of sums.split(/\r?\n/)) {
    const [hash, file] = line.trim().split(/\s+/);
    if (hash && file && file.replace(/^\*/, "") === name) return hash.toLowerCase();
  }
  return undefined;
}

export function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/** 根据 kp.js 的路径找到安装目录：<home>/lib/kp.js，且有 bin 和 runtime */
export async function locateInstall(sys: Sys, scriptPath: string): Promise<string | undefined> {
  const path = sys.platform === "windows" ? win32 : posix;
  if (path.basename(scriptPath) !== "kp.js") return undefined;
  const libDir = path.dirname(scriptPath);
  if (path.basename(libDir) !== "lib") return undefined;
  const home = path.dirname(libDir);
  const exe = sys.platform === "windows";
  const launcher = path.join(home, "bin", exe ? "kp.cmd" : "kp");
  const runtime = path.join(home, "runtime", exe ? "bun.exe" : "bun");
  if (!(await sys.exists(launcher)) || !(await sys.exists(runtime))) return undefined;
  return home;
}

export async function selfUpdate(sys: Sys, options: SelfUpdateOptions): Promise<SelfUpdateResult> {
  const home = await locateInstall(sys, options.scriptPath);
  if (!home) return { kind: "not-installed", scriptPath: options.scriptPath };

  const base = (options.downloadBase ?? DEFAULT_DOWNLOAD_BASE).replace(/\/+$/, "");
  const get = async (name: string, timeoutMs: number): Promise<string | { error: string }> => {
    const res = await sys.httpRequest(`${base}/${name}`, { timeoutMs, proxy: options.proxyUrl });
    if (!res.ok) return { error: `下载 ${name} 失败：${res.error ?? "网络错误"}` };
    if (res.status !== 200) return { error: `下载 ${name} 失败（HTTP ${res.status}）` };
    return res.body ?? "";
  };

  options.onProgress?.("正在检查最新版本…");
  const releaseText = await get("release.json", 30_000);
  if (typeof releaseText !== "string") return { kind: "error", message: releaseText.error };
  let release: { version?: unknown; bun?: unknown };
  try {
    release = JSON.parse(releaseText);
  } catch {
    return { kind: "error", message: "最新版本信息（release.json）格式不对" };
  }
  const latest = typeof release.version === "string" ? release.version : "";
  const bun = typeof release.bun === "string" ? release.bun : "";
  if (!latest || !bun) return { kind: "error", message: "最新版本信息（release.json）缺少 version 或 bun" };

  if (compareVersions(latest, options.currentVersion) <= 0) return { kind: "up-to-date", version: options.currentVersion };
  if (bun !== options.runtimeVersion) return { kind: "needs-runtime", from: options.currentVersion, to: latest, bun };

  options.onProgress?.(`正在下载 kp ${latest}…`);
  const sums = await get("SHASUMS256.txt", 30_000);
  if (typeof sums !== "string") return { kind: "error", message: sums.error };
  const expected = findSha256(sums, "kp.js");
  if (!expected) return { kind: "error", message: "校验文件里没有 kp.js，无法确认下载的文件是否完整" };
  const js = await get("kp.js", 120_000);
  if (typeof js !== "string") return { kind: "error", message: js.error };
  const actual = sha256(js);
  if (actual !== expected) {
    return { kind: "error", message: `kp.js 校验失败：下载的文件不完整或被替换了（应为 ${expected}，实际 ${actual}）` };
  }

  // 先写临时文件再改名：中途失败不会留下半个 kp.js
  const path = sys.platform === "windows" ? win32 : posix;
  const target = path.join(home, "lib", "kp.js");
  const tmp = `${target}.tmp`;
  try {
    await sys.writeFile(tmp, js);
    await sys.renameFile(tmp, target);
  } catch (err) {
    await sys.removeFile(tmp).catch(() => {});
    return { kind: "error", message: `无法写入 ${target}：${err instanceof Error ? err.message : String(err)}` };
  }
  return { kind: "updated", from: options.currentVersion, to: latest, path: target };
}

const CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;

/**
 * 查有没有新版本，供其他命令结束时提示。每天最多联网一次，其余时候用上次的结果；
 * 查不到时不报错，也过一天再试（断网时不能拖慢每个命令）。checked 有值时由调用方保存。
 */
export async function findNewVersion(
  sys: Sys,
  last: UpdateCheck | undefined,
  options: { currentVersion: string; downloadBase?: string; now?: number },
): Promise<{ newer?: string; checked?: UpdateCheck }> {
  const now = options.now ?? Date.now();
  const newer = (v: string | undefined) => (v && compareVersions(v, options.currentVersion) > 0 ? v : undefined);
  // 电脑时间被调回过去时，记录的时间会在将来：重新检查
  if (last && now >= last.at && now - last.at < CHECK_INTERVAL_MS) return { newer: newer(last.latest) };

  let latest: string | undefined;
  try {
    const { url: proxy } = await detectProxy(sys);
    const base = (options.downloadBase ?? DEFAULT_DOWNLOAD_BASE).replace(/\/+$/, "");
    const res = await sys.httpRequest(`${base}/release.json`, { timeoutMs: 3000, proxy });
    const version = res.ok && res.status === 200 ? (JSON.parse(res.body ?? "") as { version?: unknown }).version : undefined;
    // 会显示在终端里，只接受版本号的格式
    if (typeof version === "string" && /^\d+(\.\d+)+[\w.+-]*$/.test(version)) latest = version;
  } catch {
    // 查不到就不提示
  }
  latest ??= last?.latest;
  return { newer: newer(latest), checked: { at: now, latest } };
}

export function formatSelfUpdateResult(result: SelfUpdateResult, platform: Platform): string {
  switch (result.kind) {
    case "not-installed":
      return [
        `这个 kp 不是用安装脚本装的（${result.scriptPath}），不能自动升级。`,
        "用安装命令安装后，就可以用 kp update 升级：",
        `  ${INSTALL_COMMAND[platform]}`,
      ].join("\n");
    case "up-to-date":
      return `✓ 已经是最新版本 ${result.version}`;
    case "needs-runtime":
      return [
        `有新版本 ${result.to}（当前 ${result.from}），它需要新的运行时 Bun ${result.bun}。`,
        "运行时不能在 kp 运行中替换，请重新运行安装命令完成升级（已有的设置不受影响）：",
        `  ${INSTALL_COMMAND[platform]}`,
      ].join("\n");
    case "updated":
      return `✓ 已升级：${result.from} → ${result.to}`;
    case "error":
      return `✗ 升级失败：${maskProxyCredentials(result.message)}\n现在的 kp 没有被改动，可以稍后重试。`;
  }
}
