import {
  checkGitHub,
  checkMachine,
  createManifestReader,
  createRealSys,
  detectProxy,
  formatApplyPlan,
  formatCheckReport,
  formatError,
  formatGitHubCheckResult,
  isGitHubRef,
  loadManifest,
  planApply,
  scanMachine,
  type GitHubCheckResult,
  type ManifestReader,
  type ResolvedManifest,
  type Sys,
  VERSION,
} from "@kitport/core";

const HELP = `kitport ${VERSION}

用法：
  kp init     在这台电脑上建立你的清单（第一次使用）
  kp sync     按清单安装，或在多台电脑之间保持一致

团队场景：
  kp apply <地址> --dry-run   按清单预览将要安装的内容（不改动本机）
  kp check <地址>             检查本机是否与清单一致`;

export interface CliIO {
  out: (text: string) => void;
  err: (text: string) => void;
}

const defaultIO: CliIO = {
  out: (text) => console.log(text),
  err: (text) => console.error(text),
};

async function loadManifestForCli(
  target: string,
  retryCommand: string,
  sys: Sys,
  io: CliIO,
): Promise<ResolvedManifest | undefined> {
  const proxy = await detectProxy(sys);
  const baseReader = createManifestReader(sys, { proxyUrl: proxy.url });

  // 第一次要读 GitHub 上的清单时（入口清单，或本地清单 extends 的 GitHub 清单）先检查连通性，不通即停
  let netFailure: GitHubCheckResult | undefined;
  let netChecked = false;
  const reader: ManifestReader = async (ref, from) => {
    const needsGitHub = isGitHubRef(ref) || (from !== undefined && isGitHubRef(from));
    if (needsGitHub && !netChecked) {
      netChecked = true;
      const net = await checkGitHub(sys);
      if (!net.ok) netFailure = net;
    }
    if (needsGitHub && netFailure) throw new Error("无法访问 GitHub");
    return baseReader(ref, from);
  };

  const loaded = await loadManifest(target, reader);
  if (netFailure) {
    io.err(formatGitHubCheckResult(netFailure, retryCommand));
    return undefined;
  }
  if (!loaded.resolved) {
    for (const e of loaded.errors) io.err(formatError(e));
    return undefined;
  }
  return loaded.resolved;
}

async function handleApply(args: string[], sys: Sys, io: CliIO): Promise<number> {
  let target: string | undefined;
  let dryRun = false;

  for (const arg of args) {
    if (arg === "--dry-run") {
      dryRun = true;
    } else if (arg === "-h" || arg === "--help") {
      io.out("用法：kp apply <本地路径或 github:<owner>/<repo>[/<路径>]> --dry-run");
      return 0;
    } else if (arg.startsWith("-")) {
      io.err(`未知选项：${arg}\n用法：kp apply <地址> --dry-run`);
      return 1;
    } else if (target === undefined) {
      target = arg;
    } else {
      io.err(`参数过多：${arg}\n用法：kp apply <地址> --dry-run`);
      return 1;
    }
  }

  if (!target) {
    io.err("请指定清单路径或 GitHub 地址。\n用法：kp apply <地址> --dry-run");
    return 1;
  }

  if (!dryRun) {
    io.err(`安装功能尚未实现，请先加上 --dry-run 预览计划：\n  kp apply ${target} --dry-run`);
    return 1;
  }

  const resolved = await loadManifestForCli(target, `kp apply ${target} --dry-run`, sys, io);
  if (!resolved) return 1;

  // 第一次运行 winget 时可能要十几秒（更新软件源），先告诉用户在做什么
  io.err("正在扫描本机已安装的软件和运行环境…");
  const state = await scanMachine(sys);
  const plan = planApply(resolved, state);
  io.out(formatApplyPlan(plan, { dryRun: true }));
  return 0;
}

async function handleCheck(args: string[], sys: Sys, io: CliIO): Promise<number> {
  let target: string | undefined;

  for (const arg of args) {
    if (arg === "-h" || arg === "--help") {
      io.out("用法：kp check <本地路径或 github:<owner>/<repo>[/<路径>]>");
      return 0;
    } else if (arg.startsWith("-")) {
      io.err(`未知选项：${arg}\n用法：kp check <地址>`);
      return 1;
    } else if (target === undefined) {
      target = arg;
    } else {
      io.err(`参数过多：${arg}\n用法：kp check <地址>`);
      return 1;
    }
  }

  if (!target) {
    io.err("请指定清单路径或 GitHub 地址。\n用法：kp check <地址>");
    return 1;
  }

  const resolved = await loadManifestForCli(target, `kp check ${target}`, sys, io);
  if (!resolved) return 1;

  io.err("正在检查本机环境…");
  const report = await checkMachine(resolved, sys);
  io.out(formatCheckReport(report, { manifestRef: target }));
  return report.ok ? 0 : 1;
}

export async function runCli(argv: string[], sys: Sys = createRealSys(), io: CliIO = defaultIO): Promise<number> {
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
    default:
      io.err(`未知命令：${cmd}\n运行 kp help 查看用法。`);
      return 1;
  }
}

if (import.meta.main) {
  process.exit(await runCli(process.argv.slice(2)));
}
