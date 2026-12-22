import { resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import {
  addInstalled,
  blockedNames,
  checkDetails,
  checkGitHub,
  checkMachine,
  createKitRepo,
  createManifestReader,
  currentAccount,
  isGhLoggedIn,
  listGhAccounts,
  switchGhAccount,
  DEFAULT_KIT_REPO_NAME,
  composeManifest,
  countInstallActions,
  depNames,
  createRealSys,
  detectDepsState,
  detectProxy,
  executeDepsPlan,
  executeInstallPlan,
  describeResetPick,
  displayNames,
  executeReset,
  inResetOrder,
  formatCheckReport,
  formatDepsProblems,
  formatError,
  formatGitHubCheckResult,
  formatInstallSummary,
  saveInstallLog,
  formatManifest,
  formatResetPlan,
  formatResetResult,
  formatReview,
  formatSelfUpdateResult,
  formatShadowedVersions,
  inactiveNames,
  installedRecords,
  InstallProgress,
  inspectRepo,
  isConfirmed,
  isGitHubRef,
  listInstallSteps,
  loadManifest,
  maskProxyCredentials,
  planApply,
  parseManifest,
  parseNumbers,
  parseReviewAnswer,
  planDeps,
  planReset,
  resetChoices,
  proxyEnvFor,
  readInitDraft,
  readInstallDir,
  saveInstallDir,
  appsRoot,
  checkDrive,
  devRoot,
  listDrives,
  parseInstallDir,
  pickFolder,
  mergeManifests,
  mergeSettings,
  removeFromManifest,
  removeFromSettings,
  formatStored,
  readSyncedSettings,
  type KitChanges,
  type KitItem,
  type DroppedItems,
  type StoredAppSettings,
  systemDrive,
  readInstalled,
  readLastManifest,
  removeInstalled,
  rescanMise,
  reviewNames,
  reviewNotes,
  reviewPrompt,
  reviewRows,
  saveInitDraft,
  saveKitFiles,
  saveLastManifest,
  saveSyncedSettings,
  addStoreApps,
  scanApps,
  scanFor,
  scanMachine,
  scanRuntimes,
  scanSettings,
  formatSettings,
  parseSettings,
  type SettingsScan,
  suggestGitHubRef,
  unconfirmedNames,
  usableVersions,
  withInstalledPackages,
  withoutCurrent,
  withoutSteps,
  selfUpdate,
  findKitRepos,
  findNewVersion,
  locateInstall,
  readUpdateCheck,
  saveUpdateCheck,
  type DepsPlan,
  type InstallStep,
  type KitFile,
  type KitRepo,
  type InstallStepResult,
  type ResetChoice,
  type ResetItem,
  type ResetResult,
  type AppScan,
  type CheckReport,
  type GitHubCheckResult,
  type Manifest,
  type MachineState,
  type ManifestReader,
  type ProgressSink,
  type ResolvedManifest,
  type RuntimeScan,
  type Sys,
  VERSION,
} from "@kitport/core";
import { pickReset, showResetProgress } from "./reset-view.ts";
import { pickInstall, showInstallProgress, type InstallProgressView } from "./apply-view.ts";
import { checkLines } from "./check-view.ts";
import { prepareSettings } from "./settings-sync.ts";
import { pickApps, pickRemovals, pickSettings, pickVersions, scanLines, settingsLines } from "./scan-view.ts";
import { createScreen, paint, stripColor, type Screen } from "./screen.ts";
import { startSpinner } from "./views.ts";

const MANIFEST_GUIDE = "https://github.com/songzhekb/kitport/blob/main/docs/manifest.md";

const HELP = `kitport ${VERSION}
  kp init          把本机的软件和开发环境存到你的 GitHub 私有仓库
    --dry-run      只看会记录什么，不保存
  kp sync          在其他电脑上按清单安装（先列出，确认后才装）
  kp apply [清单]  安装清单里的内容（先列出来，确认后才安装）
    --dev-only     只装开发工具，不装软件
    --dry-run      只看会装什么，不安装
    --yes          不提问，直接安装
    --dir 位置     换安装位置并记住，如 D 或 D:\\Tools（kp sync 也可以用）
  kp check [清单]  检查本机和清单是否一致
  kp update        升级 kp 本身
  kp reset         删除 kitport 装过的内容（测试用）
清单可以写 owner/repo（读里面的 kit.yaml）、github:owner/repo/路径 或本地文件；不写时用上次的。
清单怎么写：${MANIFEST_GUIDE}`;

export interface CliIO {
  out: (text: string) => void;
  err: (text: string) => void;
  /** 向用户提问并返回输入的文字；未提供时从标准输入读取 */
  ask?: (prompt: string) => Promise<string>;
  /** 能否向用户提问；未提供时视为可以（测试里注入 ask 即可） */
  isInteractive?: () => boolean;
  /** 在同一行更新的状态（如已用时间）；undefined 表示清除。未提供时不显示 */
  status?: (text: string | undefined) => void;
  /** 可以重画的画面（勾选、进度动画）；未提供时用纯文字 */
  screen?: Screen;
}

async function defaultAsk(prompt: string): Promise<string> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return await rl.question(prompt);
  } finally {
    rl.close();
  }
}

/** 终端里缩进、上色；输出到文件时保持纯文字 */
function styled(stream: NodeJS.WriteStream, text: string): string {
  if (!stream.isTTY || process.env.TERM === "dumb") return text;
  return process.env.NO_COLOR ? stripColor(paint(text)) : paint(text);
}

const defaultIO: CliIO = {
  out: (text) => console.log(styled(process.stdout, text)),
  err: (text) => console.error(styled(process.stderr, text)),
  ask: (prompt) => defaultAsk(styled(process.stdout, prompt)),
  isInteractive: () => process.stdin.isTTY === true,
  // 只在终端里显示；输出到文件时会留下一堆控制符
  status: process.stderr.isTTY ? (text) => process.stderr.write(`\r\x1b[2K${text ?? ""}`) : undefined,
  screen:
    process.stdout.isTTY && process.env.TERM !== "dumb"
      ? createScreen(process.stdin, process.stdout, Boolean(process.env.NO_COLOR))
      : undefined,
};

/** 没写地址时用上次的清单；都没有时说明怎么写 */
async function resolveTarget(target: string | undefined, command: "apply" | "check", sys: Sys, io: CliIO): Promise<string | undefined> {
  if (target) {
    // owner/repo 或 GitHub 网址：本机没有同名文件时，当作 GitHub 仓库
    if (isGitHubRef(target) || (await sys.exists(resolve(target)))) return target;
    return suggestGitHubRef(target) ?? target;
  }
  const last = await readLastManifest(sys);
  if (last) return last;
  io.err(`请写上清单，例如 kp ${command} owner/repo 或 kp ${command} kit.yaml\n还没有清单？运行 kp init 生成一份，或参考示例自己写：${MANIFEST_GUIDE}`);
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

/** 能不能向用户提问；不能时说明要加 --yes（不静默取消后返回 0，调用方会以为已经准备好了） */
function canAsk(command: string, io: CliIO): boolean {
  if (!io.isInteractive || io.isInteractive()) return true;
  io.err(`当前不是交互终端，无法确认上面的改动。确认无误后请加 --yes 重新运行：\n${command} --yes`);
  return false;
}

/** 看不懂回答时重新问，最多 3 次；仍看不懂就当作取消 */
async function askUntilValid<T>(prompt: string, parse: (answer: string) => T | undefined, io: CliIO): Promise<T | undefined> {
  for (let i = 0; i < 3; i++) {
    const answer = await (io.ask ?? defaultAsk)(prompt);
    const parsed = parse(answer);
    if (parsed !== undefined) return parsed;
    io.err(`没看懂「${answer.trim()}」。`);
  }
  return undefined;
}

const SCANNING = "正在扫描本机…";
const CANCELLED = "已取消，本机没有改动。";

/** fallback：直接回车时的回答 */
async function confirm(prompt: string, io: CliIO, fallback = true): Promise<boolean> {
  const parse = (a: string) => (a.trim() === "" ? fallback : /^(y|yes)$/i.test(a.trim()) ? true : /^(n|no)$/i.test(a.trim()) ? false : undefined);
  return (await askUntilValid(prompt, parse, io)) ?? false;
}

/** 和 confirm 一样，另外可以输入 s 换 GitHub 账号；canDelete 时还可以输入 d 选择要删除的 */
async function confirmOrSwitch(prompt: string, io: CliIO, fallback: boolean, canDelete = false): Promise<"yes" | "no" | "switch" | "delete"> {
  const parse = (a: string) => {
    const t = a.trim().toLowerCase();
    if (t === "") return fallback ? "yes" : "no";
    if (t === "d" && canDelete) return "delete";
    return t === "s" ? "switch" : /^(y|yes)$/.test(t) ? "yes" : /^(n|no)$/.test(t) ? "no" : undefined;
  };
  return (await askUntilValid(prompt, parse, io)) ?? "no";
}

interface NetCheckMemo {
  /** 已经检查过的范围；ghcr 表示连 ghcr.io 也查过 */
  checked?: "github" | "ghcr";
  failure?: GitHubCheckResult;
  proxyUrl?: string;
  /** 这次运行里刚登录的，不用再问要不要换账号 */
  justLoggedIn?: boolean;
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
  /** 为 true 时，需要登录才能读的清单不报错，由调用方引导登录后重试 */
  canLogin = false,
): Promise<{ resolved?: ResolvedManifest; proxyUrl?: string; loginRequired?: boolean }> {
  if (memo.proxyUrl === undefined) {
    const proxy = await detectProxy(sys);
    memo.proxyUrl = proxy.url;
  }
  let loginRequired = false;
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
    return baseReader(ref, from);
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
  return { resolved: loaded.resolved, proxyUrl: memo.proxyUrl };
}

/** 运行较慢的检查时说明在做什么；能在同一行更新时，做完就清掉 */
async function withBusy<T>(io: CliIO, text: string, run: () => Promise<T>): Promise<T> {
  const spinner = io.screen && startSpinner(io.screen, text);
  if (!spinner) (io.status ?? io.err)(text);
  try {
    return await run();
  } finally {
    if (spinner) spinner.stop();
    else io.status?.(undefined);
  }
}

/** 显示安装进度；有画面时每项一行原地更新，否则用文字。run 结束后画面停在最后的结果 */
async function withInstallProgress<T>(
  depsPlan: DepsPlan,
  steps: InstallStep[],
  io: CliIO,
  run: (progress: ProgressSink) => Promise<T>,
): Promise<T> {
  const total = countInstallActions(depsPlan) + steps.length;
  // 只改 PATH 时没有要显示的项
  if (!io.screen || total === 0) return run(new InstallProgress(total, { line: io.err, status: io.status }));
  const view: InstallProgressView = showInstallProgress(depNames(depsPlan), steps, io.screen);
  try {
    return await run(view);
  } finally {
    view.finish();
  }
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
  return withBusy(io, "正在确认能否使用…", () => checkMachine(resolved, sys, state));
}

/** 装完后要用户留意的：没能确认的，以及实际用的不是清单版本的 */
function reportNotice(report: CheckReport | undefined): string | undefined {
  if (!report) return undefined;
  const unconfirmed = unconfirmedNames(report);
  const parts = [unconfirmed.length > 0 ? `⚠ 没能确认能否使用：${unconfirmed.join("、")}` : undefined, formatShadowedVersions(report)];
  return parts.filter((t) => t !== undefined).join("\n") || undefined;
}

/** 有的项目没有生效时，这次装的里面真正能用的；全部都生效时返回 undefined */
function workingNames(results: InstallStepResult[], report: CheckReport): string[] | undefined {
  const inactive = inactiveNames(report);
  if (!results.some((r) => r.step.kind !== "package" && inactive.has(r.step.name))) return undefined;
  const names = displayNames(report);
  return results
    .filter((r) => r.status === "done" && (r.step.kind === "package" || !inactive.has(r.step.name)))
    .map((r) => (r.step.kind === "package" ? r.step.name : (names.get(r.step.name) ?? r.step.name)));
}

/** 自动处理不了时（目录写在系统 PATH 里），帮用户打开设置页面，不用自己找 */
async function offerAliasSettings(report: CheckReport | undefined, yes: boolean, sys: Sys, io: CliIO): Promise<void> {
  const names = report ? blockedNames(report) : [];
  if (names.length === 0 || yes || sys.platform !== "windows" || (io.isInteractive && !io.isInteractive())) return;
  if (!(await confirm(`还差一步，${names.join("、")} 才能使用。现在打开设置页面？[Y/n] `, io))) return;
  const res = await sys.exec("cmd", ["/d", "/c", "start", "", "ms-settings:advanced-apps"], { timeoutMs: 10000 });
  io.out(res.exitCode === 0 ? "请在打开的页面里点「应用执行别名」，按上面的说明关闭，再打开新终端。" : "没能打开设置页面，请按上面的说明手动打开。");
}

/**
 * 没有 gh 就先装（事先说明并确认），再在当前终端登录。command 是之后要接着做的命令，why 说明为什么要登录。
 * 不能继续时说明原因或手动步骤，返回退出码；可以继续时返回 undefined。
 */
async function setUpGitHubAccess(command: string, why: string, yes: boolean, memo: NetCheckMemo, sys: Sys, io: CliIO): Promise<number | undefined> {
  let deps = await detectDepsState(sys);
  if (!deps.ghInstalled) {
    const plan = planDeps(deps, { needMise: false, needGh: true, needBrew: false }, sys.homeDir);
    if (plan.blocker) {
      io.err(`✗ ${plan.blocker}`);
      return 1;
    }
    io.out(`${why}，需要安装：${plan.actions.map((a) => `${a.label}（${a.detail}）`).join("、")}`);
    if (!yes) {
      if (!canAsk(command, io)) return 1;
      if (!(await confirm("安装 gh 并登录？[Y/n] ", io))) {
        io.out(CANCELLED);
        return 0;
      }
    }
    const result = await withInstallProgress(plan, [], io, (progress) => executeDepsPlan(plan, sys, { proxyUrl: memo.proxyUrl, progress }));
    if (!result.ok) {
      // 没有画面时，进度里已经写了原因
      if (io.screen) io.err(formatDepsProblems(result));
      return 1;
    }
    if (result.results.some((r) => r.action.kind === "install-gh" && r.fresh)) await addInstalled(sys, [{ kind: "gh" }]);
    // winget 改的是注册表里的 PATH，刷新后当前进程才能找到刚装好的 gh
    await sys.refreshPath();
    deps = await detectDepsState(sys);
  }
  return (await ensureGitHubLogin(deps.ghInstalled, command, memo, sys, io)) ? undefined : 1;
}

/** 没登录时直接在当前终端运行 gh auth login；找不到 gh、不能交互或登录没完成时，说明怎么手动处理并返回 false */
async function ensureGitHubLogin(
  ghInstalled: boolean,
  command: string,
  memo: NetCheckMemo,
  sys: Sys,
  io: CliIO,
): Promise<boolean> {
  const { proxyUrl } = memo;
  if (!ghInstalled) {
    io.out(
      [
        "",
        "请打开新终端（刚装的 gh 在新终端里才能用），然后运行：",
        "gh auth login",
        command,
      ].join("\n"),
    );
    return false;
  }
  if (await isGhLoggedIn(sys, proxyUrl)) return true;

  const manual = `请先运行 gh auth login，再重新运行 ${command}`;
  if (io.isInteractive && !io.isInteractive()) {
    io.err(`还没有登录 GitHub。${manual}`);
    return false;
  }
  io.out("登录 GitHub：在浏览器里输入验证码。kitport 不读取密码和令牌。\ngh 能访问你所有的私有仓库，kitport 只用存清单的那一个。");
  await runGhLogin(sys, proxyUrl);
  if (await isGhLoggedIn(sys, proxyUrl)) {
    await addInstalled(sys, [{ kind: "login" }]);
    memo.justLoggedIn = true;
    io.out("✓ 已登录 GitHub");
    return true;
  }
  io.err(`GitHub 登录没有完成。${manual}`);
  return false;
}

const runGhLogin = (sys: Sys, proxyUrl: string | undefined) =>
  sys.execInteractive("gh", ["auth", "login", "--hostname", "github.com", "--git-protocol", "https", "--web"], { env: proxyEnvFor(proxyUrl) });

/** 换成另一个 GitHub 账号：选已经登录过的，或登录新的。没有换成时说明原因，调用方接着用原来的账号 */
async function switchAccount(current: string, proxyUrl: string | undefined, sys: Sys, io: CliIO): Promise<void> {
  const { logins, fromEnv } = await listGhAccounts(sys, proxyUrl);
  if (fromEnv) {
    io.err(`✗ 换不了：现在用的是环境变量 ${fromEnv} 里的账号。先去掉这个环境变量，再重新运行。`);
    return;
  }
  const others = logins.filter((l) => l.toLowerCase() !== current.toLowerCase());
  let choice = 1;
  if (others.length > 0) {
    io.out(["换成哪个账号？", ...others.map((l, i) => `${i + 1}. ${l}`), `${others.length + 1}. 登录另一个账号`].join("\n"));
    const parse = (a: string) => (a.trim() === "" ? 0 : /^\d+$/.test(a.trim()) && Number(a) >= 1 && Number(a) <= others.length + 1 ? Number(a) : undefined);
    choice = (await askUntilValid("输入编号，回车不换：", parse, io)) ?? 0;
    if (choice === 0) return;
  }
  const picked = others[choice - 1];
  if (picked) {
    const error = await switchGhAccount(sys, picked);
    if (error) io.err(`✗ 没有换成 ${picked}：${error}`);
  } else {
    io.out(`浏览器里登录着 ${current} 时，用无痕窗口打开：\nhttps://github.com/login/device`);
    await runGhLogin(sys, proxyUrl);
  }
  const now = await currentAccount(sys, { proxyUrl });
  if (!now.ok) io.err(`✗ ${now.message}`);
  else if (now.login !== current) io.out(`✓ 已换成 ${now.login}（gh 也一起换）`);
  else if (!picked) io.out(`现在还是 ${current}，没有换。`);
}

/** kp sync 找到清单后走 kp apply 的流程：提示里写 kp sync，不重复检查网络，本机已经在用的版本不重装 */
interface SyncContext {
  memo: NetCheckMemo;
  /** 用户在确认安装时取消了：后面的软件设置也不动 */
  cancelled?: boolean;
}

/** 取出 --dir D:\Tools（也可以写 --dir=…）；后面没写时 dir 为空字符串 */
function takeDir(args: string[]): { rest: string[]; dir?: string } {
  const at = args.findIndex((a) => a === "--dir" || a.startsWith("--dir="));
  if (at < 0) return { rest: args };
  const joined = args[at]!.startsWith("--dir=");
  const next = args[at + 1];
  const dir = joined ? args[at]!.slice("--dir=".length) : next === undefined || next.startsWith("-") ? "" : next;
  return { rest: args.filter((_, i) => i !== at && (joined || dir === "" || i !== at + 1)), dir };
}

/** 这次要装的内容里，哪些可以换位置 */
interface Movable {
  apps: boolean;
  dev: boolean;
}

/** 软件和开发环境各装到哪个文件夹；不支持换位置的软件装完才知道，在完成页列出，这里不提 */
const placesIn = (dir: string, movable: Movable): string[] => [
  ...(movable.apps ? [`软件装到 ${appsRoot(dir)}`] : []),
  ...(movable.dev ? [`开发环境装到 ${devRoot(dir).replace(/\\mise$/, "")}`] : []),
];

/**
 * 软件装到哪里，返回盘符或文件夹；没有选过、也不用问时 dir 为空，用各软件的默认位置。
 * asked：用户用 --dir 写的。以前没选过、又有几块硬盘时才问
 */
async function chooseDir(asked: string | undefined, canPrompt: boolean, movable: Movable, sys: Sys, io: CliIO): Promise<{ dir?: string; error?: string }> {
  if (sys.platform !== "windows") return asked === undefined ? {} : { error: "--dir 目前只支持 Windows" };
  const drivesOf = () => withBusy(io, "正在检查硬盘…", () => listDrives(sys));

  if (asked !== undefined) {
    const parsed = parseInstallDir(asked, sys);
    const problem = "error" in parsed ? parsed.error : await checkDrive(parsed.dir, await drivesOf(), sys);
    if ("error" in parsed || problem) return { error: `✗ --dir：${problem}。没有安装。` };
    await saveInstallDir(sys, parsed.dir);
    return { dir: parsed.dir };
  }
  const saved = await readInstallDir(sys);
  if (saved !== undefined) {
    // 不悄悄改装到别的盘
    const problem = await checkDrive(saved, [], sys);
    return problem ? { error: `✗ ${problem}，没有安装。接上后重新运行，或用 --dir ${systemDrive(sys)[0]} 装到 ${systemDrive(sys)[0]} 盘。` } : { dir: saved };
  }
  if (!canPrompt) return {};
  const drives = await drivesOf();
  if (drives.length < 2) return {};
  // 窗口默认停在剩余空间最大的非系统盘
  const start = `${drives.sort((a, b) => Number(a.system) - Number(b.system) || b.freeBytes - a.freeBytes)[0]!.name}\\`;
  io.out(`请在弹出的窗口里选择安装位置。\n例如选 ${start}，${placesIn(start.slice(0, 2), movable).join("，")}。`);
  let title = "选择安装位置";
  let tries = 0;
  while (tries < 3) {
    let answer = await withBusy(io, "等待选择…", () => pickFolder(sys, title, start));
    if (answer === "") break;
    if (answer === undefined) {
      // 窗口弹不出来（如远程命令行），改成输入
      tries++;
      answer = (await (io.ask ?? defaultAsk)(`窗口没有弹出，请输入安装位置，回车选 ${start}：`)).trim() || start;
    }
    const parsed = parseInstallDir(answer, sys);
    const problem = "error" in parsed ? parsed.error : await checkDrive(parsed.dir, drives, sys);
    if ("error" in parsed || problem) {
      io.err(`✗ ${problem}。`);
      // 窗口会挡住终端，原因也写在窗口标题里
      title = `${problem}，请重新选择`;
      continue;
    }
    await saveInstallDir(sys, parsed.dir);
    return { dir: parsed.dir };
  }
  return { error: CANCELLED };
}

async function handleApply(args: string[], sys: Sys, io: CliIO, sync?: SyncContext): Promise<number> {
  let input: string | undefined;
  let dryRun = false;
  let devOnly = false;
  let yes = false;
  const { rest, dir } = takeDir(args);

  for (const arg of rest) {
    if (arg === "--dry-run") {
      dryRun = true;
    } else if (arg === "--dev-only") {
      devOnly = true;
    } else if (arg === "--yes" || arg === "-y") {
      yes = true;
    } else if (arg === "-h" || arg === "--help") {
      io.out("用法：kp apply [地址] [--dry-run] [--dev-only] [--yes] [--dir 位置]");
      return 0;
    } else if (arg.startsWith("-")) {
      io.err(`未知选项：${arg}\n用法：kp apply [地址] [--dry-run] [--dev-only] [--yes] [--dir 位置]`);
      return 1;
    } else if (input === undefined) {
      input = arg;
    } else {
      io.err(`参数过多：${arg}\n用法：kp apply [地址] [--dry-run] [--dev-only] [--yes] [--dir 位置]`);
      return 1;
    }
  }

  const target = await resolveTarget(input, "apply", sys, io);
  if (!target) return 1;

  const ref = quoteArg(target);
  const retryCommand = `${sync ? "kp sync" : `kp apply ${ref}`}${devOnly ? " --dev-only" : ""}${dryRun ? " --dry-run" : ""}`;
  const memo: NetCheckMemo = sync?.memo ?? {};

  let loaded = await loadManifestForCli(target, retryCommand, sys, io, memo, !dryRun);
  if (loaded.loginRequired) {
    const exitCode = await setUpGitHubAccess(`kp apply ${ref}`, "读取不到这份清单：地址可能写错了，或者是私有仓库。\n私有仓库要先登录 GitHub", yes, memo, sys, io);
    if (exitCode !== undefined) return exitCode;
    loaded = await loadManifestForCli(target, retryCommand, sys, io, memo);
  }
  if (!loaded.resolved) return 1;
  const { proxyUrl } = loaded;
  let manifest = loaded.resolved;
  if (devOnly) manifest = { ...manifest, packages: {} };
  // 清单能读到就记住；取消安装后可以直接运行 kp check
  await rememberTarget(target, sys);

  // 第一次运行 winget 时可能要十几秒（更新软件源），先告诉用户在做什么
  const [deps, machine, env] = await withBusy(io, SCANNING, () =>
    Promise.all([detectDepsState(sys), scanFor(sys, manifest), sync ? scanRuntimes(sys) : undefined]),
  );
  if (env) {
    const { skipped, ...rest } = withoutCurrent(manifest, env);
    manifest = rest;
    if (skipped.length > 0) io.out(`没有安装 ${skipped.join("、")}：本机的同类环境是你自己装的，不改动`);
  }
  let installDir: string | undefined;
  const makePlans = (resolved: ResolvedManifest) => {
    const plan = planApply(resolved, machine);
    const needPython = "python" in resolved.runtimes;
    const needMise = Object.keys(resolved.runtimes).length + Object.keys(resolved.tools).length > 0;
    // 有软件要用 brew 装时才需要 Homebrew；要用它装 mise 的情况由 planDeps 判断。gh 只在读私有清单时才装，这里不需要
    return { plan, depsPlan: planDeps(deps, { needMise, needGh: false, needBrew: plan.needBrew, needPython, miseDataDir: installDir && devRoot(installDir) }, sys.homeDir) };
  };
  let { plan, depsPlan } = makePlans(manifest);

  if (dryRun) {
    io.out(formatReview(plan, depsPlan, { dryRun: true }));
    if (depsPlan.blocker) io.out(`⚠ ${depsPlan.blocker}`);
    return 0;
  }
  if (depsPlan.blocker) {
    io.err(`✗ ${depsPlan.blocker}`);
    return 1;
  }

  const { screen } = io;
  const planned = listInstallSteps(plan);
  // 已经装过 mise 的电脑，开发环境留在原来的位置：换了位置，已装的版本就认不出来了
  const movable: Movable = {
    apps: planned.some((s) => s.kind === "package"),
    dev: planned.some((s) => s.kind !== "package") && !deps.miseInstalled && !deps.miseDirCustomized,
  };
  // 写了 --dir 时，没有要装的也记住，以后装的软件用这个位置
  if (movable.apps || movable.dev || dir !== undefined) {
    const chosen = await chooseDir(dir, !yes && io.isInteractive?.() !== false, movable, sys, io);
    if (chosen.error) {
      io.err(chosen.error);
      if (sync) sync.cancelled = true;
      return 1;
    }
    installDir = chosen.dir;
    ({ plan, depsPlan } = makePlans(manifest));
  }
  const driveNotes = installDir ? placesIn(installDir, movable) : [];
  // 有画面时，勾选页和进度里会列出要装的内容，不重复输出
  const canPick = screen !== undefined && !yes && planned.length > 0 && io.isInteractive?.() !== false;
  if (canPick) {
    const review = reviewRows(plan);
    const skipped = await pickInstall(
      {
        ...review,
        notes: (skip) => {
          const next = makePlans(withoutSteps(manifest, skip));
          return [...driveNotes, ...reviewNotes(next.plan, next.depsPlan)].map((text) => ({ text, warn: text.startsWith("⚠") }));
        },
      },
      screen,
    );
    if (!skipped) {
      io.out(CANCELLED);
      if (sync) sync.cancelled = true;
      return 0;
    }
    if (skipped.length > 0) {
      manifest = withoutSteps(manifest, skipped);
      ({ plan, depsPlan } = makePlans(manifest));
    }
  } else if (screen && yes && planned.length > 0) {
    const notes = [...driveNotes, ...reviewNotes(plan, depsPlan)];
    if (notes.length > 0) io.out(notes.join("\n"));
  } else io.out([formatReview(plan, depsPlan), ...driveNotes].join("\n"));
  if (depsPlan.actions.length === 0 && listInstallSteps(plan).length === 0) {
    const report = await checkActualVersions(manifest, machine, deps.miseShimsDir, sys, io);
    const shadowed = report && formatShadowedVersions(report);
    if (shadowed) io.out(`✓ 清单里的内容都已经装好。\n${shadowed}`);
    else if (!report || report.ok) io.out("✓ 本机和清单一致。");
    else io.out("✓ 清单里的内容都已经装好。可以运行 kp check 确认实际用到的版本。");
    await offerAliasSettings(report, yes, sys, io);
    return 0;
  }

  if (!yes && !canPick) {
    if (!canAsk(retryCommand, io)) return 1;
    const steps = listInstallSteps(plan);
    if (steps.length === 0) {
      if (!(await confirm("继续？[Y/n] ", io))) {
        io.out(CANCELLED);
        if (sync) sync.cancelled = true;
        return 0;
      }
    } else {
      const answer = await askUntilValid(
        reviewPrompt(steps),
        (text) => {
          const parsed = parseReviewAnswer(text, steps);
          return parsed.kind === "invalid" ? undefined : parsed;
        },
        io,
      );
      if (!answer || answer.kind === "cancel" || (answer.kind === "skip" && answer.steps.length === steps.length)) {
        io.out(CANCELLED);
        if (sync) sync.cancelled = true;
        return 0;
      }
      if (answer.kind === "skip") {
        manifest = withoutSteps(manifest, answer.steps);
        ({ plan, depsPlan } = makePlans(manifest));
        io.out(`跳过：${answer.steps.map((s) => s.name).join("、")}\n将安装：${reviewNames(plan, depsPlan).join("、")}`);
      }
    }
  }

  // 只有需要从网上下载东西时才检查 GitHub 连通性（纯修改本地 PATH 不需要联网）
  const steps = listInstallSteps(plan);
  const total = countInstallActions(depsPlan) + steps.length;
  const checkNetwork = () => ensureGitHubReachable(sys, memo, sys.platform === "macos");
  if (total > 0 && !(await (screen ? withBusy(io, "正在检查网络…", checkNetwork) : checkNetwork()))) {
    io.err(formatGitHubCheckResult(memo.failure!, retryCommand));
    return 1;
  }

  let depsOk = true;
  let miseUnavailable: string | undefined;
  let backupPath: string | undefined;
  // 装好一项记一项，中途按 Ctrl+C 也不会漏。扫描出错时分不清是不是本来就有的，不记，避免 kp reset 误删
  const recordStep = async (result: InstallStepResult) => {
    if (machine.warnings.length === 0) await addInstalled(sys, installedRecords(plan, { results: [result] }));
  };
  let problemText: string | undefined;
  const startedAt = new Date();
  const installResult = await withInstallProgress(depsPlan, steps, io, async (progress) => {
    if (depsPlan.actions.length > 0) {
      const depsResult = await executeDepsPlan(depsPlan, sys, { proxyUrl, progress });
      const problems = formatDepsProblems(depsResult);
      // 进度画面还在更新，等它结束再输出
      if (problems && screen) problemText = problems;
      else if (problems) io.out(problems);
      backupPath = depsResult.results.find((r) => r.backupPath)?.backupPath;
      depsOk = depsResult.ok;
      const fresh = (kind: string) => depsResult.results.some((r) => r.action.kind === kind && r.fresh);
      await addInstalled(sys, [
        ...(fresh("install-mise") ? [{ kind: "mise" as const }] : []),
        ...(fresh("set-mise-dir") ? [{ kind: "mise-dir" as const }] : []),
        ...(fresh("enable-mise-shims") ? [{ kind: "shims" as const }] : []),
        ...depsResult.results.flatMap((r) => (r.movedFromBefore ? [{ kind: "path-order" as const, name: r.movedFromBefore }] : [])),
      ]);
      if (depsResult.results.some((r) => r.action.kind === "install-mise" && r.status === "failed")) {
        miseUnavailable = "mise 没装成功（见上方），这一项没有安装";
      }
      // 刚装的 mise 在当前进程里还找不到：刷新 PATH，接下来的安装才能用上
      if (depsResult.needNewTerminal) await sys.refreshPath();
    }
    return steps.length > 0 ? executeInstallPlan(plan, sys, { proxyUrl, miseUnavailable, progress, onStepDone: recordStep, appsRoot: installDir && appsRoot(installDir) }) : undefined;
  });
  if (problemText) io.out(problemText);
  const totalMs = Date.now() - startedAt.getTime();
  if (installResult) {
    const items = installResult.results.map((r) => ({ name: r.step.name, kind: r.step.kind, ok: r.status === "done", totalMs: r.totalMs ?? 0, waitMs: r.waitMs, prefetched: r.prefetched }));
    await saveInstallLog(sys, { version: VERSION, startedAt: startedAt.toISOString(), totalMs, items });
  }

  const finish = async (results: InstallStepResult[], report: CheckReport | undefined) => {
    io.out(
      formatInstallSummary(
          { results },
          {
            usable: report && usableVersions(report),
            working: report && workingNames(results, report),
            notice: reportNotice(report),
            confirmed: report && isConfirmed(report),
            backupDir: backupPath?.replace(/[\\/][^\\/]+$/, ""),
            retryCommand: sync && "kp sync",
          },
        ),
    );
    await offerAliasSettings(report, yes, sys, io);
  };

  if (!installResult) {
    if (!depsOk) return 1;
    await finish([], await checkActualVersions(manifest, machine, deps.miseShimsDir, sys, io));
    return 0;
  }

  const report = miseUnavailable
    ? undefined
    : await checkActualVersions(manifest, withInstalledPackages(await rescanMise(sys, machine), plan, installResult), deps.miseShimsDir, sys, io);
  backupPath ??= installResult.miseConfigBackup;
  await finish(installResult.results, report);
  return depsOk && installResult.ok ? 0 : 1;
}

/** yes 删除 kitport 装的全部；输入编号就只删选中的，还要再输入 yes。取消或看不懂时返回 undefined */
async function askWhatToReset(recorded: ResetItem[], choices: ResetChoice[], io: CliIO): Promise<ResetItem[] | undefined> {
  let picked: ResetItem[] | undefined;
  for (let misses = 0; misses < 3; ) {
    const target = picked ?? recorded;
    const question = picked
      ? `${describeResetPick(picked)}\nyes 确认，编号重选，回车取消：`
      : recorded.length > 0
        ? "yes 删除 kitport 装的，编号只删选中的（如 1 3-5），回车取消："
        : "输入编号选择要删除的（如 1 3-5），回车取消：";
    const answer = await (io.ask ?? defaultAsk)(question);
    const text = answer.trim().toLowerCase();
    if (text === "" || text === "n" || text === "no") return undefined;
    if (text === "yes" && target.length > 0) return target;
    const numbers = parseNumbers(text, choices.length);
    if (numbers) picked = numbers.flatMap((n) => choices[n - 1]!.items);
    else {
      misses++;
      io.err(text === "y" ? "删除后不能撤销，请输入完整的 yes。" : `没看懂「${answer.trim()}」。`);
    }
  }
  return undefined;
}

/** 清空测试环境：删有记录的「kitport 装的」全部，或只删按编号选中的；删除前必须输入 yes */
async function handleReset(args: string[], sys: Sys, io: CliIO): Promise<number> {
  const yes = args.includes("--yes") || args.includes("-y");
  const unknown = args.filter((a) => a !== "--yes" && a !== "-y");
  if (unknown.length > 0) {
    io.err(`未知参数：${unknown.join(" ")}\n用法：kp reset [--yes]`);
    return 1;
  }

  const last = await readLastManifest(sys);
  // 上次的清单读不到也能继续，只是列不出其中本机已有的软件
  const quiet: CliIO = { ...io, err: () => {}, out: () => {}, screen: undefined };
  const [deps, scanned, installed, ghLoggedIn, loaded] = await withBusy(io, SCANNING, () => Promise.all([
    detectDepsState(sys),
    scanMachine(sys),
    readInstalled(sys),
    isGhLoggedIn(sys),
    last ? loadManifestForCli(last, "", sys, quiet) : Promise.resolve(undefined),
  ]));
  const storeIds = [...Object.values(loaded?.resolved?.packages ?? {}).map((p) => p.winget), ...installed.map((r) => (r.kind === "package" ? r.name : undefined))];
  const machine = await addStoreApps(sys, scanned, storeIds);
  for (const w of machine.warnings) io.err(`⚠ ${w}，下面的列表可能不完整。`);
  const items = planReset({ deps, machine, ghLoggedIn, installed, manifest: loaded?.resolved });
  if (items.length === 0) {
    await saveLastManifest(sys, undefined);
    io.out("没有需要删除的内容，已经是干净的环境。");
    return 0;
  }
  const choices = resetChoices(items);
  const recorded = items.filter((i) => i.recorded);
  if (yes && recorded.length === 0) {
    io.err("没有记录是 kitport 装的内容，--yes 不会删除其他内容。请不加 --yes 运行，按编号选择。");
    return 1;
  }
  const { screen } = io;
  // 有画面时，勾选页和进度里会列出来
  if (!screen || (!yes && io.isInteractive?.() === false)) io.out(formatResetPlan(choices));
  let picked: ResetItem[] | undefined = recorded;
  if (!yes) {
    if (recorded.length === 0 && io.isInteractive && !io.isInteractive()) {
      io.err("没有记录是 kitport 装的内容。要删除其他内容，请在终端里运行 kp reset，按编号选择。");
      return 1;
    }
    if (!canAsk("kp reset", io)) return 1;
    picked = screen
      ? (await pickReset(choices, screen))?.flatMap((c) => c.items)
      : await askWhatToReset(recorded, choices, io);
    if (!picked) {
      io.out(CANCELLED);
      return 0;
    }
  }

  const targets = picked;
  const chosen = inResetOrder(choices.filter((c) => targets.includes(c.items[0]!)), (c) => c.items[0]!);
  const view = screen && showResetProgress(chosen, screen);
  let results: ResetResult[];
  try {
    results = await executeReset(targets, sys, machine, view ?? { onProgress: io.status ?? io.err, onNote: io.err });
  } finally {
    if (view) view.finish();
    else io.status?.(undefined);
  }
  await removeInstalled(sys, results.filter((r) => !r.error).map((r) => r.item.record));
  // 只删其中几个时还会接着用这份清单
  if (recorded.length > 0 && recorded.every((r) => picked.includes(r))) await saveLastManifest(sys, undefined);
  io.out(formatResetResult(results, last ? `kp apply ${quoteArg(last)}` : "kp apply <地址>", view !== undefined));
  return results.every((r) => !r.error) ? 0 : 1;
}

async function handleCheck(args: string[], sys: Sys, io: CliIO): Promise<number> {
  let input: string | undefined;

  for (const arg of args) {
    if (arg === "-h" || arg === "--help") {
      io.out("用法：kp check [地址]");
      return 0;
    } else if (arg.startsWith("-")) {
      io.err(`未知选项：${arg}\n用法：kp check [地址]`);
      return 1;
    } else if (input === undefined) {
      input = arg;
    } else {
      io.err(`参数过多：${arg}\n用法：kp check [地址]`);
      return 1;
    }
  }

  const target = await resolveTarget(input, "check", sys, io);
  if (!target) return 1;

  const { resolved } = await loadManifestForCli(target, `kp check ${quoteArg(target)}`, sys, io);
  if (!resolved) return 1;
  await rememberTarget(target, sys);

  const report = await withBusy(io, "正在检查本机环境…", () => checkMachine(resolved, sys));
  if (io.screen) io.screen.print(checkLines(checkDetails(report), io.screen.columns()));
  else io.out(formatCheckReport(report));
  return report.ok ? 0 : 1;
}

/** 选好的内容，都是要写进仓库的文字。本机没有可以同步的设置时没有 settings：不动仓库里的 */
interface ChosenKit {
  kit: string;
  settings?: string;
  dropped?: DroppedItems;
}

/** 选软件、版本和设置；取消时返回 undefined */
async function chooseKit(scan: AppScan, env: RuntimeScan, settings: SettingsScan, sys: Sys, screen: Screen): Promise<ChosenKit | undefined> {
  const apps = await pickApps(scan, env, screen);
  const versions = apps && (await pickVersions(env, screen));
  const chosen = versions && (await pickSettings(settings, scan, apps, screen));
  if (!chosen) return undefined;
  return {
    kit: formatManifest(composeManifest(apps.chosen, versions.chosen.runtimes, versions.chosen.tools)),
    ...(settings.apps.length > 0 && { settings: formatSettings(chosen.chosen, sys.platform) }),
    dropped: { kit: composeManifest(apps.dropped, versions.dropped.runtimes, versions.dropped.tools), settings: chosen.dropped.map(({ app, vault }) => ({ app, vault })) },
  };
}

const settingsCount = (text: string | undefined) => (text === undefined ? 0 : (parseSettings(text)?.length ?? 0));

/** 各类有几项；具体内容勾选时已经看过，不再列出 */
function describeKit({ packages, runtimes, tools }: Manifest, settings: string | undefined): string {
  const size = (items: object) => Object.keys(items).length;
  const counts: [string, number][] = [["软件", size(packages)], ["运行环境", size(runtimes)], ["命令行工具", size(tools)], ["软件设置", settingsCount(settings)]];
  return counts.flatMap(([label, n]) => (n > 0 ? [`${label} ${n} 项`] : [])).join("，");
}

const names = (items: string[]) => (items.length > 8 ? `${items.slice(0, 8).join("、")} 等` : items.join("、"));

/** 合并进已有清单时会改什么。更新和删除的找不回来，全部列出来 */
function describeChanges({ added, updated, kept }: KitChanges, removed: KitItem[]): string[] {
  return [
    ...(added.length > 0 ? [`新增 ${added.length} 项：${names(added)}`] : []),
    ...(updated.length > 0 ? [`更新 ${updated.length} 项：${updated.join("、")}`] : []),
    ...(removed.length > 0 ? [`删除 ${removed.length} 项：${removed.map((i) => (i.kind === "settings" ? `${i.name} 的设置` : i.name)).join("、")}`] : []),
    ...(kept > removed.length ? [`其余 ${kept - removed.length} 项不变`] : []),
  ];
}

/** 把本机的内容合并进仓库里的清单，再去掉取消勾选的和 extra；仓库里的看不懂时返回原因，不能覆盖 */
function mergeIntoRepo(kit: Manifest, mine: StoredAppSettings[], target: { file?: KitFile; settings?: KitFile }, dropped: ChosenKit["dropped"], extra: KitItem[]): { undecided: KitItem[]; removed: KitItem[]; next: ChosenKit; changes: KitChanges; losesComments: boolean } | { error: string } {
  const unreadable = (file: string) => ({ error: `看不懂仓库里的 ${file}，没有保存。可能是新版 kp 保存的，运行 kp update 升级后再试；如果手动改过，请检查格式。` });
  const old = target.file ? parseManifest(target.file.text, "清单").manifest : { schemaVersion: 1, packages: {}, runtimes: {}, tools: {} };
  if (!old) return unreadable("kit.yaml");
  const oldSettings = target.settings ? parseSettings(target.settings.text) : [];
  if (!oldSettings) return unreadable("settings.json");
  const merged = mergeManifests(old, kit);
  const settings = mergeSettings(oldSettings, mine);
  const changed = (c: KitChanges) => c.added.length + c.updated.length > 0;
  const rest = [...merged.rest, ...settings.rest];
  // 本机有、被取消勾选的；剩下的是其他电脑存的，或默认就没有勾选的
  const others = dropped ? [...mergeManifests(old, dropped.kit).rest, ...mergeSettings(oldSettings, dropped.settings.map((s) => ({ ...s, platform: "windows", files: {} }))).rest] : rest;
  const isDropped = (i: KitItem) => !others.some((o) => o.kind === i.kind && o.key === i.key);
  const removed = [...rest.filter(isDropped), ...extra];
  // 没有变化的文件保持原样，不重新排版
  const rewrites = !target.file || changed(merged) || removed.some((i) => i.kind !== "settings");
  const rewritesSettings = changed(settings) || removed.some((i) => i.kind === "settings");
  return {
    undecided: rest.filter((i) => !isDropped(i)),
    removed,
    next: {
      kit: rewrites ? formatManifest(removeFromManifest(merged.content, removed)) : target.file!.text,
      ...((target.settings || mine.length > 0) && { settings: rewritesSettings ? formatStored(removeFromSettings(settings.apps, removed)) : target.settings!.text }),
    },
    changes: { added: [...merged.added, ...settings.added], updated: [...merged.updated, ...settings.updated], kept: merged.kept + settings.kept, rest },
    losesComments: rewrites && /^\s*#|\s#/m.test(target.file?.text ?? ""),
  };
}

/** 找一个能用的仓库名：被占用或公开时让用户换一个。取消或出错时返回 undefined */
async function chooseRepo(login: string, proxyUrl: string | undefined, sys: Sys, io: CliIO) {
  for (let name = DEFAULT_KIT_REPO_NAME; ; ) {
    const fullName = `${login}/${name}`;
    const res = await withBusy(io, "正在查看 GitHub 上的仓库…", () => inspectRepo(sys, fullName, { proxyUrl }));
    if (!res.ok && res.reason !== "bad-name") {
      io.err(`✗ ${res.message}`);
      return undefined;
    }
    if (res.ok && (res.info.status === "missing" || res.info.status === "kitport")) {
      return { name, fullName, exists: res.info.status === "kitport", ...(res.info.status === "kitport" && { file: res.info.file, settings: res.info.settings }) };
    }
    io.out(!res.ok ? res.message : res.info.status === "public" ? `${fullName} 已经存在，而且是公开的，不能用来保存清单。` : `${fullName} 已经存在，而且不是 kitport 的仓库。`);
    name = (await (io.ask ?? defaultAsk)("换一个仓库名（回车取消）：")).trim();
    if (!name) return undefined;
  }
}

/** 确定存到哪个账号的哪个仓库，并让用户确认；按 s 可以换账号。没有确认时返回退出码 */
async function chooseTarget(chosen: ChosenKit, kit: Manifest, later: string, proxyUrl: string | undefined, sys: Sys, io: CliIO, screen: Screen) {
  const mine = (chosen.settings !== undefined && parseSettings(chosen.settings)) || [];
  // 清单内容只写一次，换账号后不再重复
  let described = false;
  for (;;) {
    const account = await currentAccount(sys, { proxyUrl });
    if (!account.ok) {
      io.err(`✗ ${account.message}\n${later}`);
      return 1;
    }
    const target = await chooseRepo(account.login, proxyUrl, sys, io);
    if (!target) {
      io.out(later);
      return 1;
    }
    // 按 d 另外选的要删除的内容；删完回到确认这一步
    let extra: KitItem[] = [];
    let answer: "yes" | "no" | "switch" | "delete";
    do {
      const found = mergeIntoRepo(kit, mine, target, chosen.dropped, extra);
      if ("error" in found) {
        io.err(`✗ ${found.error}\n${later}`);
        return 1;
      }
      const { next, changes, removed, undecided } = found;
      const canDelete = undecided.length > 0;
      const unchanged = target.file !== undefined && changes.added.length + changes.updated.length + removed.length === 0;
      if (unchanged) io.out(`✓ 清单没有变化：https://github.com/${target.fullName}`);
      else {
        io.out(
          [
            `保存到 ${target.fullName}（私有仓库，${target.exists ? "已有" : "新建"}）`,
            ...(target.file ? describeChanges(changes, removed) : described ? [] : [describeKit(kit, next.settings)]),
            ...(found.losesComments ? ["⚠ kit.yaml 里手写的注释不会保留，可在 GitHub 历史记录里找回。"] : []),
          ].join("\n"),
        );
        described = true;
      }
      // 没有变化时不用保存；仍然可以删除，或存到别的账号下
      const keys = [unchanged ? "回车结束" : "回车保存", ...(unchanged ? [] : ["n 取消"]), ...(canDelete ? ["d 删除其他内容"] : []), "s 换账号"];
      answer = await confirmOrSwitch(`${keys.join("，")}：`, io, true, canDelete);
      if (answer === "delete") extra = (await pickRemovals(undecided, extra, screen)) ?? extra;
      else if (unchanged && answer !== "switch") return { ...target, next, removed, unchanged };
      else if (answer === "yes") return { ...target, next, removed, unchanged };
      else if (answer === "no") {
        io.out(`没有保存。${later}`);
        return 0;
      }
    } while (answer === "delete");
    await switchAccount(account.login, proxyUrl, sys, io);
  }
}

/** kp init：选好后先存在本地，确认后才登录 GitHub、建私有仓库并保存。中断后重新运行会接着保存 */
async function handleInit(args: string[], sys: Sys, io: CliIO): Promise<number> {
  if (args.includes("--dry-run")) return handleInitPreview(args, sys, io);
  if (args.length > 0) {
    io.err(`未知参数：${args.join(" ")}\n用法：kp init [--dry-run]`);
    return 1;
  }
  if (!io.screen || io.isInteractive?.() === false) {
    io.err("kp init 要在终端里勾选，请直接在终端窗口里运行。");
    return 1;
  }
  const memo: NetCheckMemo = {};
  if (!(await withBusy(io, "正在检查网络…", () => ensureGitHubReachable(sys, memo, false)))) {
    io.err(formatGitHubCheckResult(memo.failure!, "kp init"));
    return 1;
  }

  let chosen = await readInitDraft(sys);
  let kit = chosen && parseManifest(chosen.kit, "清单").manifest;
  if (kit) {
    io.out(`上次的清单还没保存（${describeKit(kit, chosen?.settings)}）。`);
    if (!(await confirm("回车接着保存，n 重新选择：", io))) kit = undefined;
  }
  if (!kit) {
    io.out("把本机软件和开发环境保存到你的 GitHub 私有仓库，不读取密码和密钥等信息。");
    if (!(await confirm("开始？[Y/n] ", io))) {
      io.out(CANCELLED);
      return 0;
    }
    const [scan, env, settings] = await withBusy(io, SCANNING, () => Promise.all([scanApps(sys), scanRuntimes(sys), scanSettings(sys)]));
    // 列表为空时没有勾选页可以显示提醒；软件没扫描出来就不要接着保存
    const noApps = scan.apps.length + scan.optional.length === 0;
    if (noApps && scan.warnings.length > 0) {
      io.err([...scan.warnings.map((w) => `✗ ${w}`), "没有列出任何软件，所以没有继续。处理好后重新运行 kp init。"].join("\n"));
      return 1;
    }
    if (env.runtimes.length + env.tools.length === 0) for (const w of env.warnings) io.err(`⚠ ${w}`);
    chosen = await chooseKit(scan, env, settings, sys, io.screen);
    if (!chosen) {
      io.out(CANCELLED);
      return 0;
    }
    kit = parseManifest(chosen.kit, "清单").manifest!;
    if (Object.keys({ ...kit.packages, ...kit.runtimes, ...kit.tools }).length + settingsCount(chosen.settings) === 0) {
      io.out("什么都没有选，没有保存。");
      return 0;
    }
    await saveInitDraft(sys, chosen);
  }

  const later = "选好的内容留在本机，运行 kp init 接着保存。";
  const exitCode = await setUpGitHubAccess("kp init", "保存清单要登录 GitHub", false, memo, sys, io);
  if (exitCode !== undefined) {
    io.out(later);
    return exitCode;
  }
  const { proxyUrl } = memo;
  const target = await chooseTarget(chosen!, kit, later, proxyUrl, sys, io, io.screen);
  if (typeof target === "number") return target;
  const { next, unchanged } = target;
  const saved = unchanged || await withBusy(io, "正在保存…", async () => {
    const repo = await createKitRepo(sys, { name: target.name, proxyUrl });
    // 带上确认时看到的那一版：之后被别处改过就不会覆盖
    return repo.ok ? saveKitFiles(sys, repo.repo.fullName, next, { expected: { kit: target.file?.sha, settings: target.settings?.sha }, proxyUrl }) : repo;
  });
  if (saved !== true && !saved.ok) {
    io.err(`✗ ${saved.message}\n${later}`);
    return 1;
  }
  await saveInitDraft(sys, undefined);
  await saveLastManifest(sys, `github:${target.fullName}`);
  // 只记本机保存的：其他电脑的设置还没还原到本机，记了以后就不会再还原
  const mine = chosen!.settings === undefined ? undefined : parseSettings(chosen!.settings);
  const synced = removeFromSettings(await readSyncedSettings(sys), target.removed);
  if (mine || target.removed.some((i) => i.kind === "settings")) await saveSyncedSettings(sys, mergeSettings(synced, mine ?? []).apps);
  if (!unchanged) io.out(`✓ 已保存：https://github.com/${target.fullName}\n其他电脑装好 kitport 后，运行 kp sync`);
  return 0;
}

/** 有好几份清单时选一份：上次用过的直接用，否则让用户选。取消或不能提问时返回 undefined */
async function pickKitRepo(repos: KitRepo[], canSwitch: boolean, sys: Sys, io: CliIO): Promise<KitRepo | "switch" | undefined> {
  const last = (await readLastManifest(sys))?.toLowerCase();
  const used = repos.find((r) => last === `github:${r.fullName}`.toLowerCase());
  if (used) return used;
  if (repos.length === 1) {
    const only = repos[0]!;
    if (!canSwitch) return only;
    // 第一次用这一份：电脑上原来登录的可能是别的账号
    const answer = await confirmOrSwitch(`用 ${only.fullName} 这份清单？回车确认，n 取消，s 换账号：`, io, true);
    if (answer === "no") io.out(CANCELLED);
    return answer === "yes" ? only : answer === "switch" ? "switch" : undefined;
  }
  io.out(["找到几份清单：", ...repos.map((r, i) => `${i + 1}. ${r.fullName}（${r.updatedAt.slice(0, 10)} 更新）`)].join("\n"));
  if (io.isInteractive?.() === false) {
    io.err("请写明用哪一份，例如 kp apply " + repos[0]!.fullName);
    return undefined;
  }
  const parse = (a: string) => {
    const t = a.trim().toLowerCase();
    if (canSwitch && t === "s") return "switch" as const;
    return t === "" ? 0 : /^\d+$/.test(t) && repos[Number(t) - 1] ? Number(t) : undefined;
  };
  const n = await askUntilValid(`用哪一份？输入编号${canSwitch ? "，s 换账号" : ""}，回车取消：`, parse, io);
  if (n === "switch") return n;
  if (!n) io.out(CANCELLED);
  return n ? repos[n - 1] : undefined;
}

/** kp sync：在登录的 GitHub 账号下找到清单，按它安装。日常的双向同步还没做 */
async function handleSync(args: string[], sys: Sys, io: CliIO): Promise<number> {
  const unknown = takeDir(args).rest.filter((a) => !["--dry-run", "--yes", "-y"].includes(a));
  if (unknown.length > 0) {
    io.err(`未知参数：${unknown.join(" ")}\n用法：kp sync [--dry-run] [--yes] [--dir 位置]`);
    return 1;
  }
  const memo: NetCheckMemo = {};
  if (!(await withBusy(io, "正在检查网络…", () => ensureGitHubReachable(sys, memo, false)))) {
    io.err(formatGitHubCheckResult(memo.failure!, "kp sync"));
    return 1;
  }
  const yes = args.includes("--yes") || args.includes("-y");
  if (args.includes("--dry-run")) {
    // 预览不改动本机，所以不装 gh、不登录
    if (!(await isGhLoggedIn(sys, memo.proxyUrl))) {
      io.err("还没有登录 GitHub，找不到你的清单。请先运行 kp sync，按提示登录。");
      return 1;
    }
  } else {
    const exitCode = await setUpGitHubAccess("kp sync", "你的清单在 GitHub 私有仓库里，要先登录", yes, memo, sys, io);
    if (exitCode !== undefined) return exitCode;
  }
  // 不能提问、--yes、--dry-run 时不问换账号
  const canSwitch = io.isInteractive?.() !== false && !yes && !args.includes("--dry-run");
  let repo: KitRepo | undefined;
  while (!repo) {
    const found = await withBusy(io, "正在查找你的清单…", () => findKitRepos(sys, { proxyUrl: memo.proxyUrl }));
    if (!found.ok) {
      io.err(`✗ ${found.message}`);
      return 1;
    }
    const { account, repos } = found;
    if (repos.length === 0) {
      io.err(
        [
          `账号 ${account.login} 下没有找到 kitport 清单${account.accessUnknown ? "，也可能是当前登录没有权限读取它" : ""}。`,
          canSwitch ? "第一次使用：运行 kp init。" : "清单在别的账号下：运行 gh auth login 换账号。第一次使用：运行 kp init。",
        ].join("\n"),
      );
      if (!canSwitch || !(await confirm("清单在别的账号下？换账号 [y/N] ", io, false))) return 1;
    } else {
      const picked = await pickKitRepo(repos, canSwitch && !memo.justLoggedIn, sys, io);
      if (!picked) return io.isInteractive?.() === false ? 1 : 0;
      if (picked !== "switch") repo = picked;
    }
    if (!repo) await switchAccount(account.login, memo.proxyUrl, sys, io);
  }
  io.out(`✓ 找到你的清单 ${repo.fullName}（${repo.updatedAt.slice(0, 10)} 更新）`);
  if (!repo.private) io.out("⚠ 这个仓库是公开的，任何人都能看到你的清单。建议在 GitHub 上改为私有。");
  // 不能提问又没加 --yes 时，下面会说明并停下，不用看设置
  const canProceed = yes || args.includes("--dry-run") || io.isInteractive?.() !== false;
  const settings =
    canProceed &&
    (await prepareSettings(sys, repo.fullName, { proxyUrl: memo.proxyUrl, yes, dryRun: args.includes("--dry-run") }, {
      out: io.out,
      err: io.err,
      busy: (text, run) => withBusy(io, text, run),
      confirm: (prompt, fallback) => confirm(prompt, io, fallback),
    }));
  const sync: SyncContext = { memo };
  const exitCode = await handleApply([`github:${repo.fullName}`, ...args], sys, io, sync);
  if (!settings || sync.cancelled) return exitCode;
  return (await settings()) ? 1 : exitCode;
}

/** kp init --dry-run：在终端里选好后显示会生成的清单；不能勾选或加了 --all 时只列出扫描结果。都不保存 */
async function handleInitPreview(args: string[], sys: Sys, io: CliIO): Promise<number> {
  const unknown = args.filter((a) => a !== "--dry-run" && a !== "--all");
  if (unknown.length > 0) {
    io.err(`未知参数：${unknown.join(" ")}\n用法：kp init --dry-run [--all]`);
    return 1;
  }
  io.out("预览，不保存，也不改动本机。");
  const [scan, env, settings] = await withBusy(io, SCANNING, () => Promise.all([scanApps(sys), scanRuntimes(sys), scanSettings(sys)]));
  const settingsPart = settingsLines(settings, io.screen?.columns() ?? 100);
  if (settingsPart.length > 0) settingsPart.unshift("");
  if (io.screen && !args.includes("--all") && io.isInteractive?.() !== false) {
    const chosen = await chooseKit(scan, env, settings, sys, io.screen);
    if (!chosen) {
      io.out(CANCELLED);
      return 0;
    }
    io.screen.print(["", "  会生成这样的清单（没有保存）", "", ...chosen.kit.trimEnd().split("\n").map((l) => (l ? `  ${l}` : "")), ...settingsPart]);
    return 0;
  }
  const lines = [...scanLines(scan, env, args.includes("--all")), ...settingsPart];
  if (io.screen) io.screen.print(["", ...lines]);
  else io.out(lines.map((l) => stripColor(l).replace(/^ {2}/, "").trimEnd()).join("\n"));
  return scan.apps.length === 0 && scan.warnings.length > 0 ? 1 : 0;
}

async function handleSelfUpdate(args: string[], sys: Sys, io: CliIO): Promise<number> {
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
async function startUpdateCheck(cmd: string | undefined, sys: Sys, io: CliIO, scriptPath: string) {
  if ((cmd !== "apply" && cmd !== "check" && cmd !== "sync") || !io.isInteractive?.()) return undefined;
  if (!(await locateInstall(sys, scriptPath))) return undefined;
  return findNewVersion(sys, await readUpdateCheck(sys), {
    currentVersion: VERSION,
    downloadBase: sys.env("KITPORT_DOWNLOAD_BASE") || undefined,
  });
}

export async function runCli(
  argv: string[],
  sys: Sys = createRealSys(),
  io: CliIO = defaultIO,
  scriptPath: string = process.argv[1] ?? "",
): Promise<number> {
  try {
    const updateCheck = startUpdateCheck(argv[0], sys, io, scriptPath).catch(() => undefined);
    const code = await dispatch(argv, sys, io);
    // 命令结束后再保存：命令自己也会写同一个文件，同时写会互相覆盖
    const update = await updateCheck;
    if (update?.checked) await saveUpdateCheck(sys, update.checked);
    if (update?.newer) io.err(`kp 有新版本 ${update.newer}（当前 ${VERSION}），运行 kp update 升级`);
    return code;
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
    case "reset":
      return handleReset(rest, sys, io);
    case "update":
    case "upgrade":
      return handleSelfUpdate(rest, sys, io);
    case "init":
      return handleInit(rest, sys, io);
    case "sync":
      return handleSync(rest, sys, io);
    default:
      io.err(`未知命令：${cmd}\n运行 kp help 查看用法。`);
      return 1;
  }
}

if (import.meta.main) {
  process.exit(await runCli(process.argv.slice(2)));
}
