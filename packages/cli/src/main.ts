import { createRealSys, maskProxyCredentials, saveUpdateCheck, VERSION, type Sys } from "@kitport/core";
import { handleApply } from "./apply-cmd.ts";
import { handleCheck } from "./check-cmd.ts";
import { handleInit } from "./init-cmd.ts";
import { defaultIO, type CliIO } from "./io.ts";
import { MANIFEST_GUIDE } from "./manifest-target.ts";
import { handleReset } from "./reset-cmd.ts";
import { syncOnce } from "./sync-cmd.ts";
import { handleUninstall } from "./uninstall-cmd.ts";
import { handleSelfUpdate, startUpdateCheck } from "./update-cmd.ts";

export type { CliIO } from "./io.ts";

const HELP = `kitport ${VERSION}
  kp sync [文件]   保存或还原软件和设置，以后用它同步
    --save         只保存本机的变化
    --restore      只还原到本机
    --choose       重新选择要同步什么、存在哪里
    --dry-run      只看会改什么，不改动
    --yes          不提问，只还原，不保存
    --dir 位置     换安装位置并记住，如 D 或 D:\\Tools
  kp apply [清单]  按团队清单安装（先列出来，确认后才安装）
    --dev-only     只装开发工具，不装软件
    --dry-run      只看会装什么，不安装
    --yes          不提问，直接安装
  kp check [清单]  检查本机和清单是否一致
  kp update        升级 kp 本身
  kp uninstall     卸载 kp，装过的软件默认保留
清单可以写 owner/repo（读里面的 kit.yaml）、github:owner/repo/路径 或本地文件；不写时用上次的。
清单怎么写：${MANIFEST_GUIDE}`;

export async function runCli(
  argv: string[],
  sys: Sys = createRealSys(),
  io: CliIO = defaultIO,
  scriptPath: string = process.argv[1] ?? "",
): Promise<number> {
  try {
    io.screen?.section(true);
    const updateCheck = startUpdateCheck(argv[0], sys, io, scriptPath).catch(() => undefined);
    const code = await dispatch(argv, sys, io, scriptPath);
    // 命令结束后再保存：命令自己也会写同一个文件，同时写会互相覆盖
    const update = await updateCheck;
    if (update?.checked) await saveUpdateCheck(sys, update.checked);
    if (update?.newer) io.screen?.section();
    if (update?.newer) io.err(`kp 有新版本 ${update.newer}（当前 ${VERSION}），运行 kp update 升级`);
    return code;
  } catch (e) {
    // 没预料到的错误（如读不了注册表、磁盘写不进）：显示一行原因，不把程序堆栈丢给用户
    io.err(`✗ 出错了：${maskProxyCredentials(e instanceof Error ? e.message : String(e))}`);
    return 1;
  }
}

async function dispatch(argv: string[], sys: Sys, io: CliIO, scriptPath: string): Promise<number> {
  const [cmd, ...rest] = argv;
  switch (cmd) {
    case "--version":
    case "-v":
      io.out(VERSION);
      return 0;
    case undefined:
    case "help":
    case "--help":
    case "-h":
      io.out(HELP);
      return 0;
    case "apply":
      return handleApply(rest, sys, io);
    case "check":
      return handleCheck(rest, sys, io);
    case "reset":
      return handleReset(rest, sys, io);
    case "uninstall":
      return handleUninstall(rest, sys, io, scriptPath);
    case "update":
    case "upgrade":
      return handleSelfUpdate(rest, sys, io);
    case "init":
      return handleInit(rest, sys, io);
    case "sync":
      return syncOnce(rest, sys, io);
    default:
      io.err(`未知命令：${cmd}\n运行 kp help 查看用法。`);
      return 1;
  }
}

if (import.meta.main) {
  process.exit(await runCli(process.argv.slice(2)));
}
