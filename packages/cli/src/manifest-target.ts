// 命令后面写的清单地址：没写时用上次的，读取并说明问题。
import {
  createManifestReader,
  detectProxy,
  formatError,
  formatGitHubCheckResult,
  isGitHubRef,
  loadManifest,
  readLastManifest,
  resolvePath,
  saveLastManifest,
  suggestGitHubRef,
  type ManifestReader,
  type ResolvedManifest,
  type Sys,
} from "@kitport/core";
import { ensureGitHubReachable, type NetCheckMemo } from "./github-access.ts";
import { withBusy, type CliIO } from "./io.ts";

export const MANIFEST_GUIDE = "https://github.com/songzhekb/kitport/blob/main/docs/manifest.md";

/** 没写地址时用上次的清单；都没有时说明怎么写 */
export async function resolveTarget(target: string | undefined, command: "apply" | "check", sys: Sys, io: CliIO): Promise<string | undefined> {
  if (target) {
    // owner/repo 或 GitHub 网址：本机没有同名文件时，当作 GitHub 仓库
    if (isGitHubRef(target) || (await sys.exists(resolvePath(target)))) return target;
    return suggestGitHubRef(target) ?? target;
  }
  const last = await readLastManifest(sys);
  if (last) return last;
  io.err(`请写上清单，例如 kp ${command} owner/repo 或 kp ${command} kit.yaml\n还没有清单？运行 kp sync 生成一份，或参考示例自己写：${MANIFEST_GUIDE}`);
  return undefined;
}

/** 记住清单地址；本地路径存成绝对路径，换个目录运行也能找到 */
export function rememberTarget(target: string, sys: Sys): Promise<void> {
  return saveLastManifest(sys, isGitHubRef(target) ? target : resolvePath(target));
}

export async function loadManifestForCli(
  target: string,
  retryCommand: string,
  sys: Sys,
  io: CliIO,
  memo: NetCheckMemo = {},
  /** 为 true 时，需要登录才能读的清单不报错，由调用方引导登录后重试 */
  canLogin = false,
): Promise<{ resolved?: ResolvedManifest; /** 清单的文字；引用了别的清单时只有最外面这份 */ text?: string; proxyUrl?: string; loginRequired?: boolean }> {
  if (memo.proxyUrl === undefined) {
    const proxy = await detectProxy(sys);
    memo.proxyUrl = proxy.url;
  }
  let loginRequired = false;
  let text: string | undefined;
  const baseReader = createManifestReader(sys, {
    proxyUrl: memo.proxyUrl,
    onLoginRequired: () => {
      loginRequired = true;
    },
  });

  // 第一次要读 GitHub 上的清单时（入口清单，或本地清单 extends 的 GitHub 清单）先检查连通性，不通即停
  const reader: ManifestReader = async (ref, from) => {
    const needsGitHub = isGitHubRef(ref) || (from !== undefined && isGitHubRef(from));
    if (needsGitHub && !(await ensureGitHubReachable(sys, memo, false))) {
      throw new Error("无法访问 GitHub");
    }
    const read = await baseReader(ref, from);
    if (from === undefined) text = read.text;
    return read;
  };

  // 从 GitHub 读取可能要等几秒
  const load = () => loadManifest(target, reader);
  const loaded = io.screen ? await withBusy(io, "正在读取清单…", load) : await load();
  if (memo.failure) {
    io.err(formatGitHubCheckResult(memo.failure, retryCommand));
    return {};
  }
  if (!loaded.resolved && loginRequired && canLogin) return { loginRequired };
  if (!loaded.resolved) {
    for (const e of loaded.errors) io.err(formatError(e));
    return {};
  }
  return { resolved: loaded.resolved, text, proxyUrl: memo.proxyUrl };
}
