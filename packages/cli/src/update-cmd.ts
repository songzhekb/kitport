// kp update，和其他命令运行时的新版本检查。
import { detectProxy, findNewVersion, formatSelfUpdateResult, locateInstall, readUpdateCheck, selfUpdate, VERSION, type Sys } from "@kitport/core";
import type { CliIO } from "./io.ts";
import { startSpinner } from "./views.ts";

export async function handleSelfUpdate(args: string[], sys: Sys, io: CliIO): Promise<number> {
  if (args.length === 1 && ["-h", "--help"].includes(args[0]!)) {
    io.out("用法：kp update\n升级 kp 程序本身，不影响清单和已装的软件。");
    return 0;
  }
  if (args.length > 0) {
    io.err(`kp update 不需要参数：${args.join(" ")}`);
    return 1;
  }
  const proxy = await detectProxy(sys);
  const spinner = io.screen && startSpinner(io.screen, "正在检查最新版本…");
  const result = await selfUpdate(sys, {
    currentVersion: VERSION,
    runtimeVersion: typeof Bun !== "undefined" ? Bun.version : "",
    scriptPath: process.argv[1] ?? "",
    downloadBase: sys.env("KITPORT_DOWNLOAD_BASE") || undefined,
    proxyUrl: proxy.url,
    onProgress: spinner ? spinner.set : io.err,
  }).finally(() => spinner?.stop());
  const text = formatSelfUpdateResult(result, sys.platform);
  if (result.kind === "updated" || result.kind === "up-to-date") {
    io.out(text);
    return 0;
  }
  io.err(text);
  return 1;
}

/**
 * 和命令同时查新版本，命令结束后才提示，不打断也不拖慢命令。
 * 只在用户自己运行 apply / check、且 kp 是用安装脚本装的时候查（脚本、CI、从源码运行时不查）。
 */
export async function startUpdateCheck(cmd: string | undefined, sys: Sys, io: CliIO, scriptPath: string) {
  if ((cmd !== "apply" && cmd !== "check" && cmd !== "sync") || !io.isInteractive?.()) return undefined;
  if (!(await locateInstall(sys, scriptPath))) return undefined;
  return findNewVersion(sys, await readUpdateCheck(sys), {
    currentVersion: VERSION,
    downloadBase: sys.env("KITPORT_DOWNLOAD_BASE") || undefined,
  });
}
