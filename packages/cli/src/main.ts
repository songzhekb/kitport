import { resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import {
  checkGitHub,
  checkMachine,
  createManifestReader,
  createRealSys,
  detectDepsState,
  detectProxy,
  executeDepsPlan,
  executeInstallPlan,
  formatApplyPlan,
  formatCheckReport,
  formatDepsExecutionResult,
  formatDepsPlan,
  formatError,
  formatGitHubCheckResult,
  formatInstallSummary,
  formatSelfUpdateResult,
  formatShadowedVersions,
  isGitHubRef,
  listInstallSteps,
  loadManifest,
  maskProxyCredentials,
  planApply,
  planDeps,
  proxyEnvFor,
  readLastManifest,
  rescanMise,
  saveLastManifest,
  scanMachine,
  selfUpdate,
  type DepsState,
  type CheckReport,
  type GitHubCheckResult,
  type MachineState,
  type ManifestReader,
  type ResolvedManifest,
  type Sys,
  VERSION,
} from "@kitport/core";

const MANIFEST_GUIDE = "https://github.com/songzhekb/kitport/blob/main/docs/manifest.md";

const HELP = `kitport ${VERSION}

用法：
  kp apply [地址] [--dry-run] [--yes]   按清单准备依赖并安装（加 --dry-run 仅预览）
  kp check [地址]                       检查本机是否与清单一致
  kp self-update                        升级 kp 到最新版本

  [地址] 是本地清单路径，或 github:<owner>/<repo>[/<路径>]；不写时使用上次的地址
  还没有清单？参考示例写一份：${MANIFEST_GUIDE}

开发中（还不能用）：
  kp init     在这台电脑上建立你的清单（第一次使用）
  kp sync     按清单安装，或在多台电脑之间保持一致`;

const NOT_YET = (cmd: string) =>
  `kp ${cmd} 还在开发中，暂时不能用。\n现在可以用 kp apply <地址> 按清单安装，kp check <地址> 检查本机是否与清单一致。`;

export interface CliIO {
  out: (text: string) => void;
  err: (text: string) => void;
  /** 交互式确认；未提供时从标准输入读取 */
  confirm?: (prompt: string) => Promise<boolean>;
  /** 能否向用户提问；未提供时视为可以（测试里注入 confirm 即可） */
  isInteractive?: () => boolean;
  /** 在同一行更新的状态（如已用时间）；undefined 表示清除。未提供时不显示 */
  status?: (text: string | undefined) => void;
}

async function defaultConfirm(prompt: string): Promise<boolean> {
  if (!process.stdin.isTTY) return false;
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = (await rl.question(prompt)).trim().toLowerCase();
    return answer === "" || answer === "y" || answer === "yes";
  } finally {
    rl.close();
  }
}

const defaultIO: CliIO = {
  out: (text) => console.log(text),
  err: (text) => console.error(text),
  confirm: defaultConfirm,
  isInteractive: () => process.stdin.isTTY === true,
  // 只在终端里显示；输出到文件时会留下一堆控制符
  status: process.stderr.isTTY ? (text) => process.stderr.write(`\r\x1b[2K${text ?? ""}`) : undefined,
};

/** 没写地址时用上次的清单；都没有时说明怎么写 */
async function resolveTarget(target: string | undefined, usage: string, sys: Sys, io: CliIO): Promise<string | undefined> {
  if (target) return target;
  const last = await readLastManifest(sys);
  if (last) {
    io.err(`使用上次的清单：${last}`);
    return last;
  }
  io.err(`请指定清单路径或 GitHub 地址。\n用法：${usage}\n还没有清单？参考示例写一份：${MANIFEST_GUIDE}`);
  return undefined;
}

/** 记住清单地址；本地路径存成绝对路径，换个目录运行也能找到 */
function rememberTarget(target: string, sys: Sys): Promise<void> {
  return saveLastManifest(sys, isGitHubRef(target) ? target : resolve(target));
}

/** 把地址放进提示的命令里：含空格等特殊字符时加引号，用户才能直接复制运行 */
function quoteArg(arg: string): string {
  return /[\s&|;<>()$`'"]/.test(arg) ? `"${arg}"` : arg;
}

/** 改动电脑前确认一次 */
async function confirmChanges(
  prompt: string,
  target: string,
  yes: boolean,
  io: CliIO,
): Promise<"yes" | "cancelled" | "failed"> {
  if (yes) return "yes";
  // 脚本或 CI 里没法提问：明确报错，不要静默取消后返回 0（调用方会以为已经准备好了）
  if (io.isInteractive && !io.isInteractive()) {
    io.err(`当前不是交互终端，无法确认上面的改动。确认无误后请加 --yes 重新运行：\n  kp apply ${quoteArg(target)} --yes`);
    return "failed";
  }
  if (await (io.confirm ?? defaultConfirm)(prompt)) return "yes";
  io.out("已取消，本机没有做任何改动。");
  return "cancelled";
}

interface NetCheckMemo {
  /** 已经检查过的范围；ghcr 表示连 ghcr.io 也查过 */
  checked?: "github" | "ghcr";
  failure?: GitHubCheckResult;
  proxyUrl?: string;
}

async function ensureGitHubReachable(
  sys: Sys,
  memo: NetCheckMemo,
  includeGhcr: boolean,
): Promise<boolean> {
  const covered = memo.checked === "ghcr" || (memo.checked === "github" && !includeGhcr);
  if (!memo.failure && !covered) {
    memo.checked = includeGhcr ? "ghcr" : "github";
    const net = await checkGitHub(sys, { includeGhcr });
    if (net.proxy.url) memo.proxyUrl = net.proxy.url;
    if (!net.ok) memo.failure = net;
  }
  return !memo.failure;
}

async function loadManifestForCli(
  target: string,
  retryCommand: string,
  sys: Sys,
  io: CliIO,
  memo: NetCheckMemo = {},
): Promise<{ resolved?: ResolvedManifest; proxyUrl?: string }> {
  if (memo.proxyUrl === undefined) {
    const proxy = await detectProxy(sys);
    memo.proxyUrl = proxy.url;
  }
  const baseReader = createManifestReader(sys, { proxyUrl: memo.proxyUrl });

  // 第一次要读 GitHub 上的清单时（入口清单，或本地清单 extends 的 GitHub 清单）先检查连通性，不通即停
  const reader: ManifestReader = async (ref, from) => {
    const needsGitHub = isGitHubRef(ref) || (from !== undefined && isGitHubRef(from));
    if (needsGitHub && !(await ensureGitHubReachable(sys, memo, false))) {
      throw new Error("无法访问 GitHub");
    }
    return baseReader(ref, from);
  };

  const loaded = await loadManifest(target, reader);
  if (memo.failure) {
    io.err(formatGitHubCheckResult(memo.failure, retryCommand));
    return {};
  }
  if (!loaded.resolved) {
    for (const e of loaded.errors) io.err(formatError(e));
    return {};
  }
  return { resolved: loaded.resolved, proxyUrl: memo.proxyUrl };
}

/**
 * kp apply 结束前确认实际用到的版本：装好了不等于会用到（nvm 等可能排在前面）。
 * 先刷新 PATH，按「新终端里的样子」检查；macOS 的 PATH 由 ~/.zshrc 决定、当前进程刷新不了，还没生效时不检查。
 */
async function checkActualVersions(
  resolved: ResolvedManifest,
  state: MachineState,
  shimsDir: string,
  sys: Sys,
  io: CliIO,
): Promise<CheckReport | undefined> {
  if (Object.keys(resolved.runtimes).length + Object.keys(resolved.tools).length === 0) return undefined;
  if (sys.platform === "windows") await sys.refreshPath();
  else if (!(sys.env("PATH") ?? "").split(":").includes(shimsDir)) return undefined;
  io.err("正在确认实际用到的版本…");
  return checkMachine(resolved, sys, state);
}

/**
 * 确保 gh 已登录（读取私有清单要用）：没登录时直接在当前终端运行 gh auth login，登录后接着往下走。
 * 刷新 PATH 后仍找不到 gh、不能交互或登录没完成时，说明怎么手动处理并返回 false。
 */
async function ensureGitHubLogin(
  ghInstalled: boolean,
  ref: string,
  proxyUrl: string | undefined,
  sys: Sys,
  io: CliIO,
): Promise<boolean> {
  if (!ghInstalled) {
    io.out(
      [
        "",
        "还差一步才能读取 GitHub 上的清单：",
        "  1. 打开一个新终端（刚装的 gh 在新终端里才能用）",
        "  2. 运行 gh auth login 登录 GitHub",
        `  3. 重新运行 kp apply ${ref}`,
      ].join("\n"),
    );
    return false;
  }
  const env = proxyEnvFor(proxyUrl);
  const loggedIn = async () =>
    (await sys.exec("gh", ["auth", "status", "--hostname", "github.com"], { env, timeoutMs: 15000 })).exitCode === 0;
  if (await loggedIn()) return true;

  const manual = `请先运行 gh auth login 登录 GitHub，再重新运行 kp apply ${ref}`;
  if (io.isInteractive && !io.isInteractive()) {
    io.err(`还没有登录 GitHub，无法读取清单。${manual}`);
    return false;
  }
  io.out(
    [
      "",
      "需要登录 GitHub 才能读取清单。",
      "  登录由 GitHub 官方工具 gh 完成，kitport 不会读取或保存你的密码和令牌。",
      "  接下来会显示一个验证码：按提示打开浏览器，输入验证码并确认授权。",
      "",
    ].join("\n"),
  );
  await sys.execInteractive("gh", ["auth", "login", "--hostname", "github.com", "--git-protocol", "https", "--web"], { env });
  if (await loggedIn()) {
    io.out("✓ 已登录 GitHub\n");
    return true;
  }
  io.err(`GitHub 登录没有完成。${manual}`);
  return false;
}

async function handleApply(args: string[], sys: Sys, io: CliIO): Promise<number> {
  let input: string | undefined;
  let dryRun = false;
  let yes = false;

  for (const arg of args) {
    if (arg === "--dry-run") {
      dryRun = true;
    } else if (arg === "--yes" || arg === "-y") {
      yes = true;
    } else if (arg === "-h" || arg === "--help") {
      io.out("用法：kp apply <本地路径或 github:<owner>/<repo>[/<路径>]> [--dry-run] [--yes]");
      return 0;
    } else if (arg.startsWith("-")) {
      io.err(`未知选项：${arg}\n用法：kp apply <地址> [--dry-run] [--yes]`);
      return 1;
    } else if (input === undefined) {
      input = arg;
    } else {
      io.err(`参数过多：${arg}\n用法：kp apply <地址> [--dry-run] [--yes]`);
      return 1;
    }
  }

  const target = await resolveTarget(input, "kp apply <地址> [--dry-run] [--yes]", sys, io);
  if (!target) return 1;

  const ref = quoteArg(target);
  const retryCommand = dryRun ? `kp apply ${ref} --dry-run` : `kp apply ${ref}`;
  const memo: NetCheckMemo = {};

  // 新电脑运行 kp apply github:... 时，还没装 gh 就无法读远程清单：先检查网络并按需安装 gh
  let depsState: DepsState | undefined;
  if (!dryRun && isGitHubRef(target)) {
    if (!(await ensureGitHubReachable(sys, memo, sys.platform === "macos"))) {
      io.err(formatGitHubCheckResult(memo.failure!, retryCommand));
      return 1;
    }
    depsState = await detectDepsState(sys);
    if (!depsState.ghInstalled) {
      const ghPlan = planDeps(
        depsState,
        { needMise: false, needGh: true, needBrew: sys.platform === "macos" },
        sys.homeDir,
      );
      if (ghPlan.blocker) {
        io.err(formatDepsPlan(ghPlan));
        return 1;
      }
      io.out(formatDepsPlan(ghPlan));
      const answer = await confirmChanges("\n继续？[Y/n] ", target, yes, io);
      if (answer !== "yes") return answer === "cancelled" ? 0 : 1;
      const ghResult = await executeDepsPlan(ghPlan, sys, { proxyUrl: memo.proxyUrl, onProgress: (msg) => io.err(msg), onTick: io.status });
      io.out(formatDepsExecutionResult(ghResult, { newTerminalHint: false }));
      if (!ghResult.ok) return 1;
      // winget 改的是注册表里的 PATH，刷新后当前进程才能找到刚装好的 gh
      await sys.refreshPath();
      depsState = await detectDepsState(sys);
    }
    if (!(await ensureGitHubLogin(depsState.ghInstalled, ref, memo.proxyUrl, sys, io))) return 1;
  }

  const { resolved, proxyUrl } = await loadManifestForCli(target, retryCommand, sys, io, memo);
  if (!resolved) return 1;

  if (dryRun) {
    // 第一次运行 winget 时可能要十几秒（更新软件源），先告诉用户在做什么
    io.err("正在扫描本机已安装的软件和运行环境…");
    const state = await scanMachine(sys);
    const plan = planApply(resolved, state);
    io.out(formatApplyPlan(plan, { dryRun: true }));
    return 0;
  }

  // 非 --dry-run：依赖准备 + 按清单安装，合成一份计划，只确认一次
  io.err("正在扫描本机已安装的软件和运行环境…");
  const [deps, machine] = await Promise.all([depsState ?? detectDepsState(sys), scanMachine(sys)]);
  const needMise = Object.keys(resolved.runtimes).length > 0 || Object.keys(resolved.tools).length > 0;
  // 只有清单来自 GitHub（或 extends 了 GitHub 上的清单）时才需要 gh；纯本地清单不因为缺 gh / winget 被拦下
  const needGh = resolved.sources.some((src) => isGitHubRef(src));
  const plan = planApply(resolved, machine);
  // 有软件要用 brew 装时才需要 Homebrew；要用它装 mise、gh 的情况由 planDeps 判断
  const depsPlan = planDeps(deps, { needMise, needGh, needBrew: plan.needBrew }, sys.homeDir);
  const steps = listInstallSteps(plan);

  if (depsPlan.blocker) {
    io.err(formatDepsPlan(depsPlan));
    return 1;
  }
  if (depsPlan.actions.length === 0 && steps.length === 0) {
    await rememberTarget(target, sys);
    io.out(formatApplyPlan(plan, { hidePrep: true }));
    const report = await checkActualVersions(resolved, machine, deps.miseShimsDir, sys, io);
    const shadowed = report && formatShadowedVersions(report);
    if (shadowed) io.out(`\n✓ 清单里的内容都已经装好，不需要再安装。\n\n${shadowed}`);
    else if (!report || report.ok) io.out("\n✓ 本机已经和清单一致，不需要安装任何东西。");
    else io.out(`\n✓ 清单里的内容都已经装好，不需要再安装。可以运行 kp check ${ref} 确认实际用到的版本。`);
    return 0;
  }

  // 只有需要从网上下载东西时才检查 GitHub 连通性（纯修改本地 PATH 不需要联网）
  const needsNetwork = steps.length > 0 || depsPlan.actions.some((a) => a.kind !== "enable-mise-shims");
  if (needsNetwork && !(await ensureGitHubReachable(sys, memo, sys.platform === "macos"))) {
    io.err(formatGitHubCheckResult(memo.failure!, retryCommand));
    return 1;
  }

  if (depsPlan.actions.length > 0) io.out(formatDepsPlan(depsPlan) + "\n");
  io.out(formatApplyPlan(plan, { hidePrep: true }));
  const prompt =
    steps.length === 0
      ? "\n将准备上述依赖，继续？[Y/n] "
      : `\n将安装 ${steps.length} 项${depsPlan.actions.length > 0 ? "（先准备依赖）" : ""}，继续？[Y/n] `;
  const answer = await confirmChanges(prompt, target, yes, io);
  if (answer !== "yes") return answer === "cancelled" ? 0 : 1;

  await rememberTarget(target, sys);

  let depsOk = true;
  let miseUnavailable: string | undefined;
  if (depsPlan.actions.length > 0) {
    const depsResult = await executeDepsPlan(depsPlan, sys, { proxyUrl, onProgress: (msg) => io.err(msg), onTick: io.status });
    io.out(formatDepsExecutionResult(depsResult, { newTerminalHint: steps.length === 0 }));
    depsOk = depsResult.ok;
    if (depsResult.results.some((r) => r.action.kind === "install-mise" && r.status === "failed")) {
      miseUnavailable = "运行环境管理工具没装成功（见上方），这一项没有安装";
    }
    // 刚装的 mise、gh 在当前进程里还找不到：刷新 PATH，接下来的安装才能用上
    if (depsResult.needNewTerminal) await sys.refreshPath();
  }

  if (steps.length === 0) return depsOk ? 0 : 1;

  const installResult = await executeInstallPlan(plan, sys, {
    proxyUrl,
    miseUnavailable,
    onProgress: (line) => io.err(line),
    onTick: io.status,
  });
  const report = miseUnavailable
    ? undefined
    : await checkActualVersions(resolved, await rescanMise(sys, machine), deps.miseShimsDir, sys, io);
  const shadowed = report && formatShadowedVersions(report);
  io.out("\n" + formatInstallSummary(installResult, plan, { manifestRef: ref, notice: shadowed }));
  return depsOk && installResult.ok ? 0 : 1;
}

async function handleCheck(args: string[], sys: Sys, io: CliIO): Promise<number> {
  let input: string | undefined;

  for (const arg of args) {
    if (arg === "-h" || arg === "--help") {
      io.out("用法：kp check <本地路径或 github:<owner>/<repo>[/<路径>]>");
      return 0;
    } else if (arg.startsWith("-")) {
      io.err(`未知选项：${arg}\n用法：kp check <地址>`);
      return 1;
    } else if (input === undefined) {
      input = arg;
    } else {
      io.err(`参数过多：${arg}\n用法：kp check <地址>`);
      return 1;
    }
  }

  const target = await resolveTarget(input, "kp check <地址>", sys, io);
  if (!target) return 1;

  const { resolved } = await loadManifestForCli(target, `kp check ${quoteArg(target)}`, sys, io);
  if (!resolved) return 1;
  await rememberTarget(target, sys);

  io.err("正在检查本机环境…");
  const report = await checkMachine(resolved, sys);
  io.out(formatCheckReport(report, { manifestRef: quoteArg(target) }));
  return report.ok ? 0 : 1;
}

async function handleSelfUpdate(args: string[], sys: Sys, io: CliIO): Promise<number> {
  if (args.length > 0) {
    io.err(`kp self-update 不需要参数：${args.join(" ")}`);
    return 1;
  }
  const proxy = await detectProxy(sys);
  const result = await selfUpdate(sys, {
    currentVersion: VERSION,
    runtimeVersion: typeof Bun !== "undefined" ? Bun.version : "",
    scriptPath: process.argv[1] ?? "",
    downloadBase: sys.env("KITPORT_DOWNLOAD_BASE") || undefined,
    proxyUrl: proxy.url,
    onProgress: (line) => io.err(line),
  });
  const text = formatSelfUpdateResult(result, sys.platform);
  if (result.kind === "updated" || result.kind === "up-to-date") {
    io.out(text);
    return 0;
  }
  io.err(text);
  return 1;
}

export async function runCli(argv: string[], sys: Sys = createRealSys(), io: CliIO = defaultIO): Promise<number> {
  try {
    return await dispatch(argv, sys, io);
  } catch (e) {
    // 没预料到的错误（如读不了注册表、磁盘写不进）：显示一行原因，不把程序堆栈丢给用户
    io.err(`✗ 出错了：${maskProxyCredentials(e instanceof Error ? e.message : String(e))}`);
    return 1;
  }
}

async function dispatch(argv: string[], sys: Sys, io: CliIO): Promise<number> {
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
    case "self-update":
      return handleSelfUpdate(rest, sys, io);
    case "init":
    case "sync":
      io.err(NOT_YET(cmd));
      return 1;
    default:
      io.err(`未知命令：${cmd}\n运行 kp help 查看用法。`);
      return 1;
  }
}

if (import.meta.main) {
  process.exit(await runCli(process.argv.slice(2)));
}
