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
  onlySelected,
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
  findApp,
  proxyEnvFor,
  documentsDir,
  bundlePlace,
  resolvePath,
  formatBundle,
  kitFilePath,
  pickKitFile,
  defaultsOff,
  failedKey,
  formatOff,
  readBundle,
  replaceKitFile,
  readInitChoices,
  saveInitChoices,
  readKitFileDir,
  saveKitFileDir,
  writeKitFile,
  type KitBundle,
  readInitDraft,
  saveSyncedKit,
  settingsSyncedWith,
  uninstallKp,
  forgetSyncedApps,
  readInstallDir,
  saveInstallDir,
  saveVaultsSeen,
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
  readSyncedKit,
  readSettingsFile,
  type SyncedKit,
  type KitChanges,
  type KitItem,
  type DeletedItem,
  type InitDraft,
  type KitContent,
  type SettingsConflict,
  ownershipOf,
  settingsRules,
  type StoredAppSettings,
  systemDrive,
  readInstalled,
  readLastManifest,
  readVaultHistory,
  removeInstalled,
  rescanMise,
  reviewNames,
  reviewNotes,
  type ReviewNote,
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
  type VaultSettings,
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
  type ScannedApp,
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
import { compareSettings, pendingTodos, prepareSettings, todoText, type Restore } from "./settings-sync.ts";
import { choiceIdOf, choicesOf, pickApps, pickAsBefore, pickEnvironment, pickRemovals, pickReplacements, presentOf, scanLines, settingsLines, settingsName, type Choices, type EnvironmentPick, type Fresh, type Picked } from "./scan-view.ts";
import { createScreen, paint, stripColor, type Screen } from "./screen.ts";
import { pickOne, startSpinner, type ChoiceRow } from "./views.ts";

const MANIFEST_GUIDE = "https://github.com/songzhekb/kitport/blob/main/docs/manifest.md";

const HELP = `kitport ${VERSION}
  kp init          保存本机的软件、开发环境和软件设置，存成文件或存到 GitHub
    --dry-run      只看会记录什么，不保存
  kp sync [文件]   在其他电脑上按清单安装，并还原软件设置（确认后才改动）
  kp apply [清单]  安装清单里的内容（先列出来，确认后才安装）
    --dev-only     只装开发工具，不装软件
    --dry-run      只看会装什么，不安装
    --yes          不提问，直接安装
    --dir 位置     换安装位置并记住，如 D 或 D:\\Tools（kp sync 也可以用）
  kp check [清单]  检查本机和清单是否一致
  kp update        升级 kp 本身
  kp uninstall     卸载 kp，装过的软件默认保留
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
  return process.env.NO_COLOR ? stripColor(paint(text, stream.columns)) : paint(text, stream.columns);
}

const defaultIO: CliIO = {
  out: (text) => {
    console.log(styled(process.stdout, text));
    defaultIO.screen?.wrote();
  },
  err: (text) => {
    console.error(styled(process.stderr, text));
    defaultIO.screen?.wrote();
  },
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
    if (isGitHubRef(target) || (await sys.exists(resolvePath(target)))) return target;
    return suggestGitHubRef(target) ?? target;
  }
  const last = await readLastManifest(sys);
  if (last) return last;
  io.err(`请写上清单，例如 kp ${command} owner/repo 或 kp ${command} kit.yaml\n还没有清单？运行 kp init 生成一份，或参考示例自己写：${MANIFEST_GUIDE}`);
  return undefined;
}

/** 记住清单地址；本地路径存成绝对路径，换个目录运行也能找到 */
function rememberTarget(target: string, sys: Sys): Promise<void> {
  return saveLastManifest(sys, isGitHubRef(target) ? target : resolvePath(target));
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

/** 只能选一个的提问：有画面时用单选页，没有画面时输编号。取消时返回 undefined */
async function chooseOne<T extends ChoiceRow>(title: string, rows: T[], selected: T, enter: string, io: CliIO): Promise<T | undefined> {
  if (io.screen) return pickOne(io.screen, { title, rows, selected, enter: () => enter });
  io.out([title, ...rows.map((r, i) => `${i + 1}. ${r.name}${r.detail ? `  ${r.detail}` : ""}`)].join("\n"));
  const answer = await askUntilValid(`输入编号，回车选 ${rows.indexOf(selected) + 1}，n 取消：`, (a) => {
    const text = a.trim().toLowerCase();
    if (text === "") return selected;
    return text === "n" ? "cancel" as const : /^\d+$/.test(text) ? rows[Number(text) - 1] : undefined;
  }, io);
  return answer === "cancel" ? undefined : answer;
}

interface NetCheckMemo {
  /** 已经检查过的范围；ghcr 表示连 ghcr.io 也查过 */
  checked?: "github" | "ghcr";
  failure?: GitHubCheckResult;
  proxyUrl?: string;
  /** 这次运行里刚登录的，不用再问要不要换账号 */
  justLoggedIn?: boolean;
  /** 这次运行里换过 gh 的账号 */
  switched?: boolean;
  /** 开始时有几条安装记录；用来判断取消前有没有装过 gh */
  recordsBefore?: number;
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
    io.screen?.section();
    io.out(`${why}，要先安装 ${plan.actions.map((a) => `${a.label}（${a.detail}）`).join("、")}`);
    if (!yes) {
      if (!canAsk(command, io)) return 1;
      if (!(await confirm("安装并登录？[Y/n] ", io))) {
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
  io.screen?.section();
  io.out("在浏览器里输入验证码登录。\n\n• kitport 不读取密码和令牌\n• gh 能访问你所有的私有仓库，kitport 只用存清单的那一个\n");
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
  let picked: string | undefined;
  if (others.length > 0) {
    const rows = [...others.map((name) => ({ name, login: name as string | undefined })), { name: "登录另一个账号", login: undefined }];
    const row = await chooseOne("换成哪个 GitHub 账号？", rows, rows[0]!, "下一步", io);
    if (!row) return;
    picked = row.login;
  }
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

/** 取消时的说明：已经装了 gh、登录或换过账号时，不能说没有改动 */
async function cancelledText(memo: NetCheckMemo, sys: Sys): Promise<string> {
  const changed = memo.justLoggedIn || memo.switched || (await readInstalled(sys)).length > (memo.recordsBefore ?? Infinity);
  return changed ? "已取消，没有安装清单里的内容。" : CANCELLED;
}

/** kp sync 找到清单后走 kp apply 的流程：提示里写 kp sync，不重复检查网络，本机已经在用的版本不重装 */
interface SyncContext {
  memo: NetCheckMemo;
  /** 重新运行时用的命令；写了清单文件时带上它 */
  command: string;
  /** 本机上次同步时的清单；第一次没有 */
  synced?: SyncedKit;
  /** 有软件设置要还原：可以一个软件都不装，继续往下走 */
  hasSettings: boolean;
  /** 清单能读懂 */
  loaded?: boolean;
  /** 清单的文字 */
  kit?: string;
  /** 下次默认再装的，写法见 SyncedKit；还没走到安装那一步时没有 */
  failed?: string[];
  /** 没装成功的软件，如 zed */
  failedApps: string[];
  /** 哪一份清单，见 SyncedKit.place */
  place: string;
  /** 用户取消勾选的软件 */
  skipped: string[];
  /** 这次要安装的软件 */
  installing: string[];
  /** 选好软件后、开始下载前，问要不要还原设置；cancel 是整个取消。没有要装的时由 kp sync 自己问 */
  askSettings: () => Promise<"cancel" | undefined>;
  /** 用户在确认时取消了：后面的软件设置也不动 */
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
const placesIn = (dir: string, movable: Movable): Required<ReviewNote>[] =>
  [
    ...(movable.apps ? [{ label: "软件装到", value: appsRoot(dir) }] : []),
    ...(movable.dev ? [{ label: "开发环境装到", value: devRoot(dir).replace(/\\mise$/, "") }] : []),
  ].map((n) => ({ ...n, text: `${n.label} ${n.value}` }));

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
  io.screen?.section();
  io.out(`请在弹出的窗口里选择安装位置。\n例如选 ${start}，${placesIn(start.slice(0, 2), movable).map((n) => n.text).join("，")}。`);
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
  // 用的是上次的清单时，重新运行也不用写
  const retryCommand = `${sync ? sync.command : input === undefined ? "kp apply" : `kp apply ${ref}`}${devOnly ? " --dev-only" : ""}${dryRun ? " --dry-run" : ""}`;
  const memo: NetCheckMemo = sync?.memo ?? {};
  memo.recordsBefore ??= (await readInstalled(sys)).length;
  const cancel = async (): Promise<number> => {
    io.out(await cancelledText(memo, sys));
    if (sync) sync.cancelled = true;
    return 0;
  };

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
  if (!sync || !dryRun) await rememberTarget(target, sys);
  if (sync) [sync.loaded, sync.kit] = [true, loaded.text];

  const { screen } = io;
  const interactive = io.isInteractive?.() !== false;
  const willPick = screen !== undefined && !yes && !dryRun && interactive;

  // 第一次运行 winget 时可能要十几秒（更新软件源），先告诉用户在做什么
  const [deps, machine, env] = await withBusy(io, SCANNING, () =>
    Promise.all([detectDepsState(sys), scanFor(sys, manifest), sync || (willPick && Object.keys(manifest.runtimes).length > 0) ? scanRuntimes(sys) : undefined]),
  );
  if (sync && env) {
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

  // kp sync 刚说过用的是哪份清单；清单引用了别的清单时才再列出来
  const hideSource = sync !== undefined && plan.sources.length === 1;
  /** 这些步骤里的软件，如 zed */
  const appKeys = (steps: InstallStep[]) =>
    steps.flatMap((s) => findApp("winget", plan.packages.find((p) => s.kind === "package" && p.id === s.name)?.installer?.name ?? "")?.key ?? []);
  /** 因为连不上 GitHub 才没装的：下次默认再装 */
  let postponed: string[] = [];
  const noteFailed = (steps: InstallStep[]) => {
    if (sync) [sync.failed, sync.failedApps] = [[...postponed, ...steps.map(failedKey)], appKeys(steps)];
  };
  const noteInstalling = () => {
    const steps = listInstallSteps(plan);
    if (sync) sync.installing = appKeys(steps);
    // 装好之前都算没成功：中途停下时下次还会再装
    noteFailed(steps);
  };
  const leaveOut = (steps: InstallStep[]) => {
    sync?.skipped.push(...appKeys(steps));
    manifest = withoutSteps(manifest, steps);
    ({ plan, depsPlan } = makePlans(manifest));
  };
  const off = env ? defaultsOff(plan, env, sync?.synced) : [];
  /** 不能勾选时，说明哪些没有装 */
  const leftOut: string[] = [];
  if (!willPick && off.length > 0) {
    leaveOut(off.map((o) => o.step));
    leftOut.push(formatOff(off, dryRun));
  }
  if (dryRun) {
    noteInstalling();
    io.out([formatReview(plan, depsPlan, { dryRun: true, hideSource }), ...leftOut].join("\n"));
    if (depsPlan.blocker) io.out(`⚠ ${depsPlan.blocker}`);
    return 0;
  }
  if (depsPlan.blocker) {
    io.err(`✗ ${depsPlan.blocker}`);
    return 1;
  }

  // 已经装过 mise 的电脑，开发环境留在原来的位置：换了位置，已装的版本就认不出来了
  const movableIn = (steps: InstallStep[]): Movable => ({
    apps: steps.some((s) => s.kind === "package"),
    dev: steps.some((s) => s.kind !== "package") && !deps.miseInstalled && !deps.miseDirCustomized,
  });
  /** 确定安装位置，重新生成计划；不能继续时返回退出码 */
  const applyDir = async (canPrompt: boolean): Promise<number | undefined> => {
    const chosen = await chooseDir(dir, canPrompt, movableIn(listInstallSteps(plan)), sys, io);
    if (chosen.error) {
      if (chosen.error === CANCELLED) await cancel();
      else io.err(chosen.error);
      return 1;
    }
    installDir = chosen.dir;
    ({ plan, depsPlan } = makePlans(manifest));
    return undefined;
  };
  const needsDir = () => Object.values(movableIn(listInstallSteps(plan))).some(Boolean);
  // 写了 --dir 时，没有要装的也记住，以后装的软件用这个位置
  if (needsDir() || dir !== undefined) {
    const failed = await applyDir(false);
    if (failed !== undefined) return failed;
  }
  const checkNetwork = () => ensureGitHubReachable(sys, memo, sys.platform === "macos");
  const reachable = () => (screen ? withBusy(io, "正在检查网络…", checkNetwork) : checkNetwork());
  // 开发环境要从 GitHub 下载：连不上时先不选，软件照样能装
  const dev = listInstallSteps(plan).filter((s) => s.kind !== "package");
  const offline = !yes && interactive && dev.length > 0 && !(await reachable());
  const isOff = (step: InstallStep) => off.some((o) => failedKey(o.step) === failedKey(step));
  if (offline && !willPick) {
    postponed = dev.map(failedKey);
    leaveOut(dev);
    leftOut.push(`现在连不上 GitHub，没有安装开发环境：${dev.map((s) => s.name.replace(/^[^:]+:/, "")).join("、")}。连上后重新运行 ${retryCommand}`);
  }
  const planned = listInstallSteps(plan);
  const placeNotes = () => (installDir ? placesIn(installDir, movableIn(listInstallSteps(plan))) : []);
  const driveNotes = placeNotes();
  const skipAll = (steps: InstallStep[]) => {
    sync?.skipped.push(...appKeys(steps));
    noteFailed([]);
    io.out("没有安装软件。");
    return 0;
  };
  // 有画面时，勾选页和进度里会列出要装的内容，不重复输出
  const canPick = willPick && planned.length > 0;
  if (canPick) {
    const review = reviewRows(plan, off, hideSource);
    const skipped = await pickInstall(
      {
        ...review,
        source: hideSource ? undefined : review.source,
        allowEmpty: sync !== undefined || planned.every((s) => isOff(s) || (offline && s.kind !== "package")),
        hasSettings: sync?.hasSettings,
        offline,
        notes: (skip) => {
          const next = makePlans(withoutSteps(manifest, skip));
          return [...(installDir ? placesIn(installDir, movableIn(listInstallSteps(next.plan))) : []), ...reviewNotes(next.plan, next.depsPlan)].map((n) => ({ ...n, warn: n.text.startsWith("⚠") }));
        },
      },
      screen,
    );
    if (!skipped) return cancel();
    if (offline) postponed = skipped.filter((s) => s.kind !== "package" && !isOff(s)).map(failedKey);
    if (skipped.length === planned.length) return skipAll(skipped);
    if (skipped.length > 0) leaveOut(skipped);
  } else if (leftOut.length > 0 && planned.length + depsPlan.actions.length === 0) {
    io.out([formatReview(plan, depsPlan, { hideSource }), ...leftOut].filter(Boolean).join("\n"));
    noteFailed([]);
    return 0;
  } else if (screen && yes && planned.length > 0) {
    const notes = [...[...driveNotes, ...reviewNotes(plan, depsPlan)].map((n) => n.text), ...leftOut];
    if (notes.length > 0) io.out(notes.join("\n"));
  } else {
    const review = [formatReview(plan, depsPlan, { hideSource }), ...driveNotes.map((n) => n.text), ...leftOut].filter(Boolean);
    if (review.length > 0) io.out(review.join("\n"));
  }
  if (depsPlan.actions.length === 0 && listInstallSteps(plan).length === 0) {
    const report = await checkActualVersions(manifest, machine, deps.miseShimsDir, sys, io);
    const shadowed = report && formatShadowedVersions(report);
    if (shadowed) io.out(`✓ 清单里的内容都已经装好。\n${shadowed}`);
    else if (!report || report.ok) io.out(sync ? "✓ 软件和开发环境都已装好。" : "✓ 本机和清单一致。");
    else io.out("✓ 清单里的内容都已经装好。可以运行 kp check 确认实际用到的版本。");
    await offerAliasSettings(report, yes, sys, io);
    noteFailed([]);
    return 0;
  }

  if (!yes && !canPick) {
    if (!canAsk(retryCommand, io)) return 1;
    const steps = listInstallSteps(plan);
    if (steps.length === 0) {
      if (!(await confirm("继续？[Y/n] ", io))) return cancel();
    } else {
      const answer = await askUntilValid(
        reviewPrompt(steps),
        (text) => {
          const parsed = parseReviewAnswer(text, steps);
          return parsed.kind === "invalid" ? undefined : parsed;
        },
        io,
      );
      const none = answer?.kind === "skip" && answer.steps.length === steps.length;
      if (none && sync) return skipAll(steps);
      if (!answer || answer.kind === "cancel" || none) return cancel();
      if (answer.kind === "skip") {
        leaveOut(answer.steps);
        io.out(`跳过：${answer.steps.map((s) => s.name).join("、")}\n将安装：${reviewNames(plan, depsPlan).join("、")}`);
      }
    }
  }

  // 勾选完再选位置：没有要装的就不用选
  if (!installDir && !yes && needsDir()) {
    const failed = await applyDir(true);
    if (failed !== undefined) return failed;
    if (installDir) io.out(placeNotes().map((n) => n.text).join("\n"));
  }
  noteInstalling();
  if ((await sync?.askSettings()) === "cancel") return cancel();

  // 要从 GitHub 下载东西时才检查：只改本地 PATH 不联网；winget 的软件来自各自的网站，下载失败的单独列出来
  const steps = listInstallSteps(plan);
  const needsGitHub = countInstallActions(depsPlan) > 0 || steps.some((s) => s.kind !== "package" || sys.platform === "macos");
  if (needsGitHub && !(await reachable())) {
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
            retryCommand: sync?.command,
          },
        ),
    );
    await offerAliasSettings(report, yes, sys, io);
  };

  noteFailed((installResult?.results ?? []).filter((r) => r.status === "failed").map((r) => r.step));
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
  const removed = await removeApps(yes, "kp reset", sys, io);
  if (typeof removed === "number") return removed;
  const { results, listed } = removed;
  if (results.length === 0) {
    await saveLastManifest(sys, undefined);
    io.out("没有需要删除的内容，已经是干净的环境。");
    return 0;
  }
  io.out(formatResetResult(results, last && (await isOwnKit(last, sys)) ? "kp sync" : last ? `kp apply ${quoteArg(last)}` : "kp sync", listed));
  return results.every((r) => !r.error) ? 0 : 1;
}

/** 选择并删除 kitport 装过的内容。没有可删的时 results 为空；取消或不能继续时返回退出码。listed：画面上已经列出删了什么 */
async function removeApps(yes: boolean, command: string, sys: Sys, io: CliIO): Promise<{ results: ResetResult[]; listed: boolean } | number> {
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
  if (items.length === 0) return { results: [], listed: false };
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
    if (!canAsk(command, io)) return 1;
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
  if (recorded.length > 0 && recorded.every((r) => picked.includes(r))) {
    await saveLastManifest(sys, undefined);
    await forgetSyncedApps(sys);
  }
  return { results, listed: view !== undefined };
}

/** 删除 kp 本身；可以连同它装的软件一起删 */
async function handleUninstall(args: string[], sys: Sys, io: CliIO, scriptPath: string): Promise<number> {
  const yes = args.includes("--yes") || args.includes("-y");
  if (args.some((a) => a !== "--yes" && a !== "-y")) {
    const help = args.some((a) => a === "-h" || a === "--help");
    (help ? io.out : io.err)("用法：kp uninstall [--yes]\n卸载 kp。--yes 不提问，装过的软件都保留。");
    return help ? 0 : 1;
  }
  const home = await locateInstall(sys, scriptPath);
  if (!home) {
    io.err("✗ 这个 kp 不是用安装命令装的，请直接删除它的文件。");
    return 1;
  }
  if (!yes) {
    if (!canAsk("kp uninstall", io)) return 1;
    const count = (await readInstalled(sys)).filter((r) => r.kind === "package" || r.kind === "runtime" || r.kind === "tool").length;
    if (count === 0) {
      if (!(await confirm("卸载 kp？[Y/n] ", io))) {
        io.out(CANCELLED);
        return 0;
      }
    } else {
      const rows = [
        { name: "只卸载 kp", detail: "装过的软件和开发环境可以照常使用", apps: false },
        { name: "连同 kp 装的软件", detail: `有 ${count} 项，下一步选择删除哪些`, apps: true },
      ];
      const row = await chooseOne("卸载 kp", rows, rows[0]!, "下一步", io);
      if (!row) {
        io.out(CANCELLED);
        return 0;
      }
      if (row.apps) {
        const removed = await removeApps(false, "kp uninstall", sys, io);
        if (typeof removed === "number") return removed;
        const failed = removed.results.filter((r) => r.error);
        if (failed.length > 0) {
          // 留着 kp 和记录，才能接着删
          io.out([...failed.map((r) => `✗ ${r.item.label} 没有成功：${r.error}`), "", "kp 还没有卸载。处理好后重新运行 kp uninstall。"].join("\n"));
          return 1;
        }
      }
    }
  }
  const result = await withBusy(io, "正在卸载 kp…", () => uninstallKp(sys, home));
  io.screen?.section();
  if (result.error) {
    io.err(`✗ 没有卸载：${result.error}`);
    return 1;
  }
  io.out(`✓ 已卸载 kp${result.left ? `\n还有文件留在 ${result.left}，不需要的话可以自己删除。` : ""}`);
  return 0;
}

/** 是不是自己的清单（kp init 存的），以后用 kp sync；团队清单用 kp apply。不联网 */
async function isOwnKit(ref: string, sys: Sys): Promise<boolean> {
  return isGitHubRef(ref) ? (await readSyncedKit(sys, ref)) !== undefined : typeof (await readBundle(sys, ref)) === "object";
}

/** 自己的清单：上次同步的记录，和里面存的软件设置（读不到时没有）。团队清单等为 undefined */
async function readPersonalKit(target: string, sys: Sys, proxyUrl: string | undefined): Promise<{ place: string; synced?: SyncedKit; settings?: StoredAppSettings[] } | undefined> {
  if (!isGitHubRef(target)) {
    const bundle = await readBundle(sys, resolvePath(target));
    if (typeof bundle !== "object") return undefined;
    const place = bundlePlace(bundle);
    return { place, synced: await readSyncedKit(sys, place), settings: bundle.settings === undefined ? [] : parseSettings(bundle.settings) };
  }
  const repo = /^github:([^/]+\/[^/]+)$/.exec(target)?.[1];
  if (repo === undefined) return undefined;
  const place = `github:${repo}`;
  const synced = await readSyncedKit(sys, place);
  if (!synced && (await readSyncedSettings(sys)).length === 0) return undefined;
  const read = await readSettingsFile(sys, repo, { proxyUrl });
  if (read.ok) return { place, synced, settings: read.file ? parseSettings(read.file.text) : [] };
  // 读不到时只有确定是自己的清单，才能拿本机的记录来比较
  return synced && { place, synced };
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

  const { resolved, proxyUrl } = await loadManifestForCli(target, `kp check ${quoteArg(target)}`, sys, io);
  if (!resolved) return 1;
  await rememberTarget(target, sys);

  const { report, settings } = await withBusy(io, "正在检查本机环境…", async () => {
    const [found, personal] = await Promise.all([checkMachine(resolved, sys), readPersonalKit(target, sys, proxyUrl)]);
    const installed = found.packages.filter((p) => p.status === "installed").map((p) => p.id);
    return {
      report: personal?.synced?.synced ? onlySelected(found, personal.synced.failed ?? []) : personal ? { ...found, fixCommand: "kp sync" } : found,
      settings: personal && (await compareSettings(sys, personal.place, personal.settings, installed)),
    };
  });
  const state = settings?.same ? "same" : settings && settings.lines.length > 0 ? "differ" : undefined;
  if (io.screen) io.screen.print(checkLines(checkDetails(report, state), io.screen.columns()));
  else io.out(formatCheckReport(report, state));
  if (settings && settings.lines.length > 0) {
    io.screen?.section();
    io.out(["设置和清单不同：", ...settings.lines].join("\n"));
  }
  const todos = await pendingTodos(sys);
  if (todos.length > 0) {
    io.screen?.section();
    io.out(todoText(todos).join("\n"));
  }
  return report.ok ? 0 : 1;
}

/** 上次的选择，draft 是没保存的那次选的；都没有时为 undefined */
async function lastChoices(sys: Sys, draft?: Choices): Promise<Choices | undefined> {
  const saved = await readInitChoices(sys);
  if (!saved && !draft) return undefined;
  // 为了登录装的 gh 不是用户自己要的；从清单还原过设置的软件，以后也接着同步
  const gh: Choices = (await readInstalled(sys)).some((r) => r.kind === "gh") ? { "app:winget:github.cli": false } : {};
  const synced = Object.fromEntries((await readSyncedSettings(sys)).map((s) => [`settings:${s.app}`, true]));
  return { ...gh, ...synced, ...saved, ...draft };
}

/** 要写进仓库的文字。本机没有可以同步的设置时没有 settings：不动仓库里的 */
interface KitText {
  kit: string;
  settings?: string;
}

interface ChosenKit extends KitText {
  /** 设置合并自哪些 Obsidian 仓库 */
  vaults: VaultSettings[];
  /** 每一项选没选，保存后记住 */
  choices: Choices;
  /** 其他电脑从清单里删掉、用户又勾上的，写法和 choices 的键一样 */
  addBack: string[];
}

/** 选软件、版本和设置，last 是上次的选择；取消时返回 undefined */
async function chooseKit(scan: AppScan, env: RuntimeScan, settings: SettingsScan, sys: Sys, screen: Screen, last?: Choices, now = last): Promise<ChosenKit | undefined> {
  const apps = await pickApps(scan, env, screen, last, now);
  const environment = apps && (await pickEnvironment(env, settings, scan, apps, screen, last, now));
  return environment && toChosenKit(apps, environment, settings, choicesOf(scan, env, settings, apps, environment, last), sys);
}

function toChosenKit(apps: Picked<ScannedApp[]>, { versions, settings: chosen }: EnvironmentPick, settings: SettingsScan, choices: Choices, sys: Sys, addBack: string[] = []): ChosenKit {
  return {
    kit: formatManifest(composeManifest(apps.chosen, versions.chosen.runtimes, versions.chosen.tools)),
    ...(settings.apps.length > 0 && { settings: formatSettings(chosen.chosen, sys.platform) }),
    vaults: chosen.chosen.flatMap((s) => s.vaults ?? []),
    choices,
    addBack,
  };
}

const isEmptyKit = ({ kit, settings }: KitText) => {
  const { packages, runtimes, tools } = parseManifest(kit, "清单").manifest!;
  return Object.keys({ ...packages, ...runtimes, ...tools }).length + settingsCount(settings) === 0;
};

const settingsCount = (text: string | undefined) => (text === undefined ? 0 : (parseSettings(text)?.length ?? 0));

/** 各类有几项；具体内容勾选时已经看过，不再列出 */
function describeKit({ packages, runtimes, tools }: Manifest, settings: string | undefined): string {
  const size = (items: object) => Object.keys(items).length;
  const counts: [string, number][] = [["软件", size(packages)], ["运行环境", size(runtimes)], ["命令行工具", size(tools)], ["软件设置", settingsCount(settings)]];
  return counts.flatMap(([label, n]) => (n > 0 ? [`${label} ${n} 项`] : [])).join("，");
}

const names = (items: string[]) => (items.length > 8 ? `${items.slice(0, 8).join("、")} 等` : items.join("、"));

/** 合并进已有清单时会改什么。更新和删除的找不回来，全部列出来 */
function describeChanges({ added, updated }: KitChanges, removed: KitItem[]): string[] {
  return [
    ...(added.length > 0 ? [`新增 ${added.length} 项：${names(added)}`] : []),
    ...(updated.length > 0 ? [`更新 ${updated.length} 项：${updated.join("、")}`] : []),
    ...(removed.length > 0 ? [`从清单删除 ${removed.length} 项（所有电脑）：${itemNames(removed)}`] : []),
  ];
}

const itemNames = (items: KitItem[]) => items.map((i) => (i.kind === "settings" ? `${i.name} 的设置` : i.name)).join("、");

/** 没有改的，说明原因 */
function describeUntouched({ newer, conflicts, settingsUpdated, deleted, gone }: Pick<MergedKit, "newer" | "conflicts" | "settingsUpdated" | "deleted" | "gone">): { text: string; warn?: boolean }[] {
  const appNames = (apps: string[]) => apps.map((app) => settingsName({ app })).join("、");
  const [also, only] = [newer.filter((a) => settingsUpdated.includes(a)), newer.filter((a) => !settingsUpdated.includes(a))];
  const open = conflicts.filter((c) => !c.used);
  const whole = open.filter((c) => c.items.length === 0 || !settingsUpdated.includes(c.app));
  return [
    ...(only.length > 0 ? [{ text: `清单里 ${appNames(only)} 的设置较新，运行 kp sync 取回` }] : []),
    ...(also.length > 0 ? [{ text: `其他电脑也改过 ${appNames(also)} 的设置，运行 kp sync 取回` }] : []),
    ...(whole.length > 0 ? [{ text: `清单里已有不同的 ${appNames(whole.map((c) => c.app))} 设置，没有改动`, warn: true }] : []),
    ...open.filter((c) => !whole.includes(c)).map((c) => ({ text: `${appNames([c.app])} 的 ${c.items.join("、")} 两边都改过，清单里的没有改动`, warn: true })),
    ...(deleted.length > 0 ? [{ text: `其他电脑已从清单删除：${names(deleted.map((d) => d.name))}，没有加回` }] : []),
    ...(gone.length > 0 ? [{ text: `本机已卸载：${itemNames(gone)}，清单里还保留着` }] : []),
  ];
}

/** 上次本机和这份清单同步时的记录；没有时按第一次处理 */
interface SyncRecord {
  base?: Manifest;
  /** 其中本机存进去的 */
  prior?: Manifest;
  failed?: string[];
  gone?: string[];
  /** 本机运行过 kp sync */
  synced?: boolean;
  settings?: StoredAppSettings[];
  /** 本机存过哪些软件的设置 */
  priorSettings: string[];
}

/** ref 是清单地址；syncedAs 见 SyncedKit.place */
async function readSyncRecord(sys: Sys, ref: string, syncedAs = ref): Promise<SyncRecord> {
  const synced = await readSyncedKit(sys, syncedAs);
  const saved = await readInitChoices(sys);
  const parse = (text: string | undefined) => (text === undefined ? undefined : parseManifest(text, "清单").manifest);
  // 不记得选过什么时，没勾选不能当成用户取消的
  const prior = saved && parse(synced?.mine);
  const sameKit = synced !== undefined || (await readLastManifest(sys))?.toLowerCase() === ref.toLowerCase();
  return {
    base: parse(synced?.kit),
    prior,
    failed: synced?.failed,
    gone: synced?.gone,
    synced: synced?.synced,
    ...(sameKit && { settings: await settingsSyncedWith(sys, syncedAs) }),
    priorSettings: prior ? Object.keys(saved!).flatMap((id) => (id.startsWith("settings:") && saved![id] ? [id.slice("settings:".length)] : [])) : [],
  };
}

/** 清单可以存到的地方；file、settings 是那里已有的内容 */
interface SaveTarget {
  place: "file" | "github";
  /** 见 SyncedKit.place */
  syncedAs: string;
  /** 给用户看的位置 */
  label: string;
  /** 以后 kp check 等用的清单地址 */
  ref: string;
  /** 选项里显示的名称；还没有存过时没有 */
  name?: string;
  file?: KitFile;
  settings?: KitFile;
  record: SyncRecord;
  /** 失败时返回原因 */
  save: (next: KitText) => Promise<string | undefined>;
}

interface MergedKit {
  /** 清单里有、本机没选的，还没有选择删除 */
  undecided: KitItem[];
  /** 其中上次本机存过、现在已经卸载的 */
  gone: KitItem[];
  removed: KitItem[];
  next: KitText;
  changes: KitChanges;
  /** 清单里较新的设置 */
  newer: string[];
  conflicts: (SettingsConflict & { used: boolean })[];
  /** 哪些软件的设置有更新 */
  settingsUpdated: string[];
  /** 其他电脑从清单删掉、没有加回的；id 是 choices 的键 */
  deleted: (Pick<DeletedItem, "name" | "replaced"> & { id: string })[];
  fresh: Fresh[];
  /** 保存后要记下的 */
  synced: { mine: string; settings: StoredAppSettings[] };
  losesComments: boolean;
}

/** 用户在保存页另外选的 */
interface Extra {
  /** 要从清单里删除的；还没有选过时没有 */
  removals?: KitItem[];
  /** 用本机的换掉清单里的 */
  useMine: string[];
}

/** 把本机的内容合并进已有的清单，再去掉取消勾选的和另外选的；仓库里的看不懂时返回原因，不能覆盖 */
function mergeIntoRepo(chosen: ChosenKit, { scan, env, settings: scanned }: Scans, target: SaveTarget, { removals = [], useMine }: Extra): MergedKit | { error: string } {
  const unreadable = (file: string) => ({ error: `看不懂${target.place === "file" ? ` ${target.label} ` : `仓库里的 ${file}`}，没有保存。可能是新版 kp 保存的，运行 kp update 升级后再试；如果手动改过，请检查格式。` });
  const old = target.file ? parseManifest(target.file.text, "清单").manifest : { schemaVersion: 1, packages: {}, runtimes: {}, tools: {} };
  if (!old) return unreadable("kit.yaml");
  const oldSettings = target.settings ? parseSettings(target.settings.text) : [];
  if (!oldSettings) return unreadable("settings.json");
  const kit = parseManifest(chosen.kit, "清单").manifest!;
  const mine = (chosen.settings !== undefined && parseSettings(chosen.settings)) || [];
  const present = presentOf(scan, env, scanned);
  // 清单整份不在了，不能当成其他电脑逐项删掉的
  const { base, prior, priorSettings, settings: baseSettings } = target.file ? target.record : { priorSettings: [] };
  const idOf = (kind: KitItem["kind"], key: string) => choiceIdOf(kind, key, kit, scan) ?? `${kind}:${key}`;
  const addBack = (kind: KitItem["kind"], key: string) => chosen.addBack.includes(idOf(kind, key));

  const merged = mergeManifests(old, kit, { base, prior, addBack });
  const settings = mergeSettings(oldSettings, mine, { base: baseSettings, sameKit: base !== undefined && target.settings !== undefined, addBack, partial: present.partial, useMine });
  const rest = [...merged.rest, ...settings.rest];
  const owners = new Map(merged.rest.map((i) => [i, ownershipOf(i, old, { prior, present: present.kit, mine: kit })]));
  const goneKit = merged.rest.filter((i) => owners.get(i) === "gone" && present.isGone(i));
  const removed = [
    ...merged.rest.filter((i) => owners.get(i) === "dropped"),
    ...settings.rest.filter((i) => priorSettings.includes(i.key) && present.settings.includes(i.key)),
  ];
  removed.push(...removals.filter((i) => rest.some((o) => isSame(o, i)) && !removed.some((o) => isSame(o, i))));
  const undecided = rest.filter((i) => !removed.some((o) => isSame(o, i)));
  // 软件卸载了，留在清单里的设置也算
  const gone = [...goneKit, ...settings.rest.filter((i) => priorSettings.includes(i.key) && !present.settings.includes(i.key) && goneKit.some((g) => g.kind === "packages" && g.key === i.key))].filter((i) => undecided.some((o) => isSame(o, i)));

  // 新发现的里面，上次同步时清单里有、现在没有的，也是其他电脑删掉的
  const missing = notInKit(pickAsBefore(scan, env, scanned, chosen.choices).fresh, old, oldSettings);
  const fresh = base ? notInKit(missing, base, baseSettings ?? []) : missing;
  const deleted = [
    ...[...merged.deleted, ...settings.deleted].map(({ kind, key, name, replaced }) => ({ id: idOf(kind, key), name, replaced })),
    ...missing.filter((f) => !fresh.includes(f)).map(({ id, name }) => ({ id, name })),
  ];
  const changed = (c: KitChanges) => c.added.length + c.updated.length > 0;
  // 没有变化的文件保持原样，不重新排版
  const rewrites = !target.file || changed(merged) || removed.some((i) => i.kind !== "settings");
  const rewritesSettings = changed(settings) || removed.some((i) => i.kind === "settings");
  // 被别的版本替换掉的运行环境本机还在用，仍然记着；其他删掉的不再算本机存的
  const notMine = (kind: KitItem["kind"], key: string) => merged.deleted.some((d) => d.kind === kind && d.key === key && !d.replaced);
  const keep = <T>(kind: KitItem["kind"], record: Record<string, T>) => Object.fromEntries(Object.entries(record).filter(([key]) => !notMine(kind, key)));
  return {
    undecided,
    gone,
    removed,
    next: {
      kit: rewrites ? formatManifest(removeFromManifest(merged.content, removed)) : target.file!.text,
      ...((target.settings || mine.length > 0) && { settings: rewritesSettings || !target.settings ? formatStored(removeFromSettings(settings.apps, removed)) : target.settings.text }),
    },
    changes: { added: [...merged.added, ...settings.added], updated: [...merged.updated, ...settings.updated], kept: merged.kept + settings.kept, rest, deleted: [...merged.deleted, ...settings.deleted] },
    newer: settings.newer,
    conflicts: settings.conflicts.map((c) => ({ ...c, used: useMine.includes(c.app) })),
    settingsUpdated: settings.updatedApps,
    deleted,
    fresh,
    synced: { mine: formatManifest({ packages: keep("packages", kit.packages), runtimes: keep("runtimes", kit.runtimes), tools: keep("tools", kit.tools) }), settings: settings.synced },
    losesComments: target.place === "github" && rewrites && /^\s*#|\s#/m.test(target.file?.text ?? ""),
  };
}

const isSame = (a: KitItem, b: KitItem) => a.kind === b.kind && a.key === b.key;

/** 找一个能用的仓库名，从 start 开始：被占用或公开时让用户换一个。取消或出错时返回 undefined */
async function chooseRepo(login: string, start: string, proxyUrl: string | undefined, sys: Sys, io: CliIO) {
  for (let name = start; ; ) {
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

/** 用户文件夹很长，「文档」里的写成「文档\\kitport.json」 */
async function shortPath(path: string, sys: Sys): Promise<string> {
  const documents = await documentsDir(sys);
  return documents !== undefined && path.startsWith(`${documents}\\`) ? `文档${path.slice(documents.length)}` : path;
}

async function fileTarget(last: string | undefined, sys: Sys): Promise<SaveTarget | { error: string }> {
  const used = last !== undefined && !isGitHubRef(last) && (await readBundle(sys, last)) !== undefined;
  const path = used ? last : await kitFilePath(sys);
  const label = await shortPath(path, sys);
  const old = await readBundle(sys, path);
  if (old === "newer") return { error: `${label} 是新版 kp 保存的，运行 kp update 升级后再试。` };
  const id = old?.id ?? crypto.randomUUID();
  return {
    place: "file",
    syncedAs: bundlePlace({ id, savedAt: "", kit: "" }),
    label,
    ref: path,
    ...(old && { name: label, file: { text: old.kit, sha: "" } }),
    ...(old?.settings !== undefined && { settings: { text: old.settings, sha: "" } }),
    record: await readSyncRecord(sys, path, old && bundlePlace(old)),
    save: (next) => writeKitFile(sys, path, formatBundle({ ...next, id })).then(() => undefined, () => `写不进 ${label}，文件可能正在使用，或没有权限。`),
  };
}

/** 登录并找到要存的仓库；不能继续时返回退出码，原因已经说明 */
async function gitHubTarget(lastRepo: string | undefined, memo: NetCheckMemo, sys: Sys, io: CliIO): Promise<SaveTarget | number> {
  if (!(await withBusy(io, "正在检查网络…", () => ensureGitHubReachable(sys, memo, false)))) {
    io.err(formatGitHubCheckResult(memo.failure!, "kp init"));
    return 1;
  }
  const exitCode = await setUpGitHubAccess("kp init", "保存到 GitHub 要登录", false, memo, sys, io);
  if (exitCode !== undefined) return exitCode;
  const { proxyUrl } = memo;
  const account = await currentAccount(sys, { proxyUrl });
  if (!account.ok) {
    io.err(`✗ ${account.message}`);
    return 1;
  }
  // 上次可能换过仓库名
  const [owner, name] = lastRepo?.split("/") ?? [];
  const start = name !== undefined && owner!.toLowerCase() === account.login.toLowerCase() ? name : DEFAULT_KIT_REPO_NAME;
  const repo = await chooseRepo(account.login, start, proxyUrl, sys, io);
  if (!repo) return 1;
  return {
    place: "github",
    syncedAs: `github:${repo.fullName}`,
    label: `https://github.com/${repo.fullName}`,
    ref: `github:${repo.fullName}`,
    name: repo.fullName,
    file: repo.file,
    settings: repo.settings,
    record: await readSyncRecord(sys, `github:${repo.fullName}`),
    save: async (next) => {
      const created = await createKitRepo(sys, { name: repo.name, proxyUrl });
      // 带上确认时看到的那一版：之后被别处改过就不会覆盖
      const saved = created.ok ? await saveKitFiles(sys, created.repo.fullName, next, { expected: { kit: repo.file?.sha, settings: repo.settings?.sha }, proxyUrl }) : created;
      return saved.ok ? undefined : saved.message;
    },
  };
}

type Merged = MergedKit & { unchanged: boolean; /** 什么都没有选，那里也还没有清单 */ empty: boolean };

/** 新发现的里面，清单里还没有的：可能是从其他电脑同步过来的 */
function notInKit(fresh: Fresh[], kit: KitContent, stored: StoredAppSettings[]): Fresh[] {
  const ids = Object.values(kit.packages).flatMap((p) => [p.winget, p.brew, p.cask]).flatMap((id) => id?.toLowerCase() ?? []);
  return fresh.filter(({ kind, key }) => (kind === "packages" ? !ids.includes(key) : kind === "settings" ? !stored.some((s) => s.app === key) : !Object.hasOwn(kit[kind], key)));
}

const LATER = "选好的内容留在本机，运行 kp init 接着保存。";

/** 本机扫描的结果 */
interface Scans {
  scan: AppScan;
  env: RuntimeScan;
  settings: SettingsScan;
}

interface SaveOptions {
  /** 刚在勾选页里选过：不用马上再给「重新选择」 */
  justChosen: boolean;
  /** 已经有没保存的草稿 */
  hasDraft: boolean;
  /** 重新选；off 是默认不勾的。取消时返回 undefined */
  reselect: (now: ChosenKit, off: string[]) => Promise<ChosenKit | undefined>;
  /** 另外加入这些 */
  join: (now: ChosenKit, ids: string[]) => ChosenKit;
}

/** 选保存在哪里，下面写明会改什么；回车就是确认。没有保存时返回退出码 */
async function chooseTarget(chosen: ChosenKit, scans: Scans, { justChosen, hasDraft, reselect, join }: SaveOptions, memo: NetCheckMemo, sys: Sys, io: CliIO, screen: Screen): Promise<(SaveTarget & Merged & { chosen: ChosenKit }) | number> {
  // 沿用上次的选择时没有草稿
  let later = hasDraft ? LATER : "";
  const last = await readLastManifest(sys);
  const lastRepo = last !== undefined && isGitHubRef(last) ? last.slice("github:".length) : undefined;
  const file = await fileTarget(last, sys);
  let github: SaveTarget | undefined;
  // 上次存在 GitHub：先看那里有什么，才能写明会改什么
  let offline = false;
  if (lastRepo !== undefined) {
    offline = !(await withBusy(io, "正在检查网络…", () => ensureGitHubReachable(sys, memo, false)));
    if (!offline && (await isGhLoggedIn(sys, memo.proxyUrl))) {
      const found = await gitHubTarget(lastRepo, memo, sys, io);
      if (typeof found !== "number") github = found;
    }
  }
  let place: SaveTarget["place"] = lastRepo === undefined ? "file" : "github";
  const extra: Record<SaveTarget["place"], Extra> = { file: { useMine: [] }, github: { useMine: [] } };
  const merge = (target: SaveTarget | { error: string }): Merged | { error: string } => {
    if ("error" in target) return target;
    const found = mergeIntoRepo(chosen, scans, target, extra[target.place]);
    if ("error" in found) return found;
    return { ...found, empty: !target.file && isEmptyKit(chosen), unchanged: target.file !== undefined && found.changes.added.length + found.changes.updated.length + found.removed.length === 0 };
  };
  const finish = async (target: SaveTarget, plan: Merged) => {
    if (!plan.empty) return { ...target, ...plan, chosen };
    await saveInitDraft(sys, undefined);
    io.out("什么都没有选，没有保存。");
    return 0;
  };
  const failed = (message: string) => {
    io.err(`✗ ${message}${later && `\n${later}`}`);
    return 1;
  };
  /** 换成新选的：先留草稿，另外选的重新来 */
  const change = async (next: ChosenKit) => {
    chosen = next;
    later = LATER;
    [extra.file, extra.github] = [{ useMine: [] }, { useMine: [] }];
    await saveInitDraft(sys, draftOf(next));
  };

  for (;;) {
    const plans = { file: merge(file), github: github && merge(github) };
    const known = "name" in file || lastRepo !== undefined || github !== undefined;
    const plan = plans[place];
    const active = plan && !("error" in plan) ? plan : undefined;
    const { undecided = [], fresh = [], conflicts = [], deleted = [] } = active ?? {};
    const rows = [
      { key: "file" as const, name: "文件", detail: "name" in file ? file.name : known ? "不用登录" : "适合换新电脑时用一次" },
      { key: "github" as const, name: "GitHub", detail: github?.name ?? (lastRepo !== undefined ? `${lastRepo}；${offline ? "现在连不上" : "需登录"}` : known ? "需登录" : "适合几台电脑经常同步；需登录") },
      ...(github ? [{ key: "account" as const, name: "其他 GitHub 账号", detail: "" }] : []),
      ...(fresh.length > 0 ? [{ key: "join" as const, name: `加入新发现的 ${fresh.length} 项`, detail: "" }] : []),
      ...(!justChosen || deleted.length > 0 ? [{ key: "again" as const, name: "重新选择要同步的内容…", detail: "" }] : []),
      ...(conflicts.length > 0 ? [{ key: "replace" as const, name: "用本机的设置换掉清单里的…", detail: "" }] : []),
      ...(undecided.length > 0 || extra[place].removals?.length ? [{ key: "remove" as const, name: "从清单里删除本机没有的内容…", detail: "" }] : []),
    ];
    const planOf = (key: (typeof rows)[number]["key"]) => (key === "file" || key === "github" ? plans[key] : undefined);
    const row = await pickOne(screen, {
      title: "保存到哪里？",
      rows,
      selected: rows.find((r) => r.key === place)!,
      enter: ({ key }) => {
        const plan = planOf(key);
        if (!plan) return key === "github" && !offline ? "登录" : "下一步";
        return "error" in plan || plan.unchanged || plan.empty ? "结束" : "保存";
      },
      notes: ({ key }) => {
        const plan = planOf(key);
        if (!plan) return key === "github" ? [{ text: describeKit(parseManifest(chosen.kit, "清单").manifest!, chosen.settings) }] : [];
        if ("error" in plan) return [{ text: plan.error, warn: true }];
        if (plan.empty) return [{ text: "什么都没有选" }];
        const found = plan.fresh.length > 0 ? [{ text: `新发现 ${plan.fresh.length} 项，还没有加入：${names(plan.fresh.map((f) => f.name))}`, warn: true }] : [];
        const reasons = describeUntouched(plan);
        if (plan.unchanged) return [{ text: "清单没有变化" }, ...reasons, ...found];
        if (!(key === "file" ? "file" in file : github?.file !== undefined)) return [{ text: describeKit(parseManifest(plan.next.kit, "清单").manifest!, plan.next.settings) }, ...found];
        // 上面已经说明原因的不再算进「其余」
        const explained = [...plan.newer, ...plan.conflicts.flatMap((c) => (c.used ? [] : [c.app]))].filter((a) => !plan.settingsUpdated.includes(a)).length + plan.gone.length;
        const others = plan.changes.kept - plan.removed.length - explained;
        return [
          ...describeChanges(plan.changes, plan.removed).map((text) => ({ text })),
          ...(plan.losesComments ? [{ text: "kit.yaml 里手写的注释不会保留，可在 GitHub 历史记录里找回。", warn: true }] : []),
          ...reasons,
          ...found,
          ...(others > 0 ? [{ text: `其余 ${others} 项不变` }] : []),
        ];
      },
    });
    if (!row) {
      // 本来就没有要保存的，不留草稿
      if (active?.unchanged) return { ...(place === "file" ? (file as SaveTarget) : github!), ...active, chosen };
      io.out(`没有保存。${later}`);
      return 0;
    }
    if (row.key === "again") {
      const next = await reselect(chosen, deleted.map((d) => d.id));
      if (next) await change(next);
      continue;
    }
    if (row.key === "join") {
      await change(join(chosen, fresh.map((f) => f.id)));
      continue;
    }
    if (row.key === "replace") {
      extra[place].useMine = (await pickReplacements(conflicts, extra[place].useMine, screen)) ?? extra[place].useMine;
      continue;
    }
    if (row.key === "remove") {
      const { removals } = extra[place];
      const { gone } = active!;
      extra[place].removals = (await pickRemovals([...(removals ?? []), ...undecided], removals ?? gone, gone, screen)) ?? removals;
      continue;
    }
    if (row.key === "file") {
      const plan = plans.file;
      return "error" in plan ? failed(plan.error) : finish(file as SaveTarget, plan);
    }
    if (row.key === "github" && github) {
      const plan = plans.github!;
      return "error" in plan ? failed(plan.error) : finish(github, plan);
    }
    if (row.key === "account") await switchAccount(github!.name!.split("/")[0]!, memo.proxyUrl, sys, io);
    const found = await gitHubTarget(lastRepo, memo, sys, io);
    // 不想装 gh：回到选择页，可以改存成文件
    if (found === 0) continue;
    if (typeof found === "number") {
      if (later) io.out(later);
      return found;
    }
    github = found;
    extra.github = { useMine: [] };
    place = "github";
    // 那里还没有清单：不会改掉什么，直接保存。换账号时回到选择页，让用户看到存到哪
    if (row.key === "github" && !found.file) {
      const plan = merge(found);
      return "error" in plan ? failed(plan.error) : finish(found, plan);
    }
  }
}

const draftOf = ({ choices, addBack }: ChosenKit): InitDraft => ({ choices, ...(addBack.length > 0 && { addBack }) });

/** kp init：选好后先存在本地，再选保存在哪里；选 GitHub 时才登录、建私有仓库。中断后重新运行会用上次的勾选接着保存 */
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
  const draft = await readInitDraft(sys);
  const last = await lastChoices(sys);
  const current = await lastChoices(sys, draft?.choices);
  if (!current) io.out("保存本机的软件、开发环境，以及软件里的主题、字体等设置。\n不保存密码和密钥。");
  const [scan, env, settings] = await withBusy(io, SCANNING, () => Promise.all([scanApps(sys), scanRuntimes(sys), readVaultHistory(sys).then((h) => scanSettings(sys, undefined, h))]));
  // 列表为空时没有勾选页可以显示提醒；软件没扫描出来就不要接着保存
  const noApps = scan.apps.length + scan.optional.length === 0;
  if (noApps && scan.warnings.length > 0) {
    io.err([...scan.warnings.map((w) => `✗ ${w}`), "没有列出任何软件，所以没有继续。处理好后重新运行 kp init。"].join("\n"));
    return 1;
  }
  if (env.runtimes.length + env.tools.length === 0) for (const w of env.warnings) io.err(`⚠ ${w}`);
  const { screen } = io;
  const kitOf = (choices: Choices, addBack: string[] = []) => {
    const { apps, environment } = pickAsBefore(scan, env, settings, choices);
    return toChosenKit(apps, environment, settings, choices, sys, addBack);
  };
  const reselect = async (now: ChosenKit, off: string[]) => {
    const unticked = Object.fromEntries(off.map((id) => [id, false]));
    const next = await chooseKit(scan, env, settings, sys, screen, last && { ...last, ...unticked }, { ...now.choices, ...unticked });
    if (!next) return undefined;
    const choices = { ...next.choices };
    // 仍然没勾的保持原样：保存页照样说明没有加回
    for (const id of off) {
      if (choices[id]) continue;
      if (now.choices[id] === undefined) delete choices[id];
      else choices[id] = now.choices[id]!;
    }
    return kitOf(choices, [...new Set([...now.addBack, ...off.filter((id) => next.choices[id])])]);
  };
  const join = (now: ChosenKit, ids: string[]) => kitOf({ ...now.choices, ...Object.fromEntries(ids.map((id) => [id, true])) }, now.addBack);

  let chosen = current && kitOf(current, draft?.addBack);
  // 上次选的本机都没有了：重新走一遍勾选页
  const justChosen = !chosen || (!draft && isEmptyKit(chosen));
  if (justChosen) {
    chosen = await chooseKit(scan, env, settings, sys, screen, last);
    if (!chosen) {
      io.out(CANCELLED);
      return 0;
    }
    if (isEmptyKit(chosen)) {
      io.out("什么都没有选，没有保存。");
      return 0;
    }
    await saveInitDraft(sys, draftOf(chosen));
  }

  const target = await chooseTarget(chosen!, { scan, env, settings }, { justChosen, hasDraft: justChosen || draft !== undefined, reselect, join }, {}, sys, io, screen);
  if (typeof target === "number") return target;
  const { next, unchanged, deleted, synced } = target;
  // 可能在最后一页重新选过
  chosen = target.chosen;
  const problem = unchanged ? undefined : await withBusy(io, "正在保存…", () => target.save(next));
  if (problem !== undefined) {
    // 重新运行就接着保存，不用再选
    await saveInitDraft(sys, draftOf(chosen));
    io.err(`✗ ${problem}\n${LATER}`);
    return 1;
  }
  await saveInitDraft(sys, undefined);
  // 其他电脑删掉、没有加回的，以后也不加；只是换了版本的仍然接着同步
  await saveInitChoices(sys, { ...chosen.choices, ...Object.fromEntries(deleted.filter((d) => !d.replaced).map((d) => [d.id, false])) });
  // 有冲突的没有存进清单，不能记成见过，否则 kp sync 看不出本机改过
  if (!target.conflicts.some((c) => !c.used && settingsRules[c.app]?.vaults)) await saveVaultsSeen(sys, chosen.vaults);
  await saveLastManifest(sys, target.ref);
  // 卸载过的只提示一次，但第一次 kp sync 时仍然不能默认装回来；重新装上的不算
  const own = parseManifest(synced.mine, "清单").manifest;
  const gone = [...new Set([...(target.record.gone ?? []), ...target.gone.map((i) => `${i.kind}:${i.key}`)])].filter((id) => {
    const [kind, key] = [id.slice(0, id.indexOf(":")), id.slice(id.indexOf(":") + 1)];
    return !Object.hasOwn(own?.[kind as "packages" | "runtimes" | "tools"] ?? {}, key);
  });
  // 只记本机保存的：其他电脑的设置还没还原到本机，记了以后就不会再还原
  const merged = (chosen.settings !== undefined && parseSettings(chosen.settings)) || [];
  const before = await readSyncedSettings(sys);
  const update = (old: StoredAppSettings[]) => [...removeFromSettings(old, target.removed).filter((o) => !merged.some((m) => m.app === o.app)), ...synced.settings];
  const records = update(before);
  if (before.length + records.length > 0) await saveSyncedSettings(sys, records);
  await saveSyncedKit(sys, { place: target.syncedAs, kit: next.kit, mine: synced.mine, settings: update(target.record.settings ?? []), ...(gone.length > 0 && { gone }), ...(target.record.synced && { synced: true }), ...(target.record.failed && { failed: target.record.failed }) });
  io.screen?.section();
  io.out(`✓ ${unchanged ? "清单没有变化" : "已保存"}：${target.label}`);
  return 0;
}

/** 有好几份清单、或第一次用这个账号时让用户选；上次用过的直接用。取消或不能提问时返回 undefined */
async function pickKitRepo(repos: KitRepo[], canSwitch: boolean, last: string | undefined, io: CliIO): Promise<KitRepo | "switch" | undefined> {
  const used = repos.find((r) => last?.toLowerCase() === `github:${r.fullName}`.toLowerCase());
  if (used) return used;
  if (repos.length === 1 && !canSwitch) return repos[0]!;
  if (io.isInteractive?.() === false) {
    io.err([...repos.map((r) => `${r.fullName}（${r.updatedAt.slice(0, 10)} 更新）`), `找到几份清单，请写明用哪一份，例如 kp apply ${repos[0]!.fullName}`].join("\n"));
    return undefined;
  }
  // 电脑上原来登录的可能是别的账号
  const rows = [
    ...repos.map((repo) => ({ name: repo.fullName, detail: `${repo.updatedAt.slice(0, 10)} 更新`, repo: repo as KitRepo | "switch" })),
    ...(canSwitch ? [{ name: "其他 GitHub 账号", detail: "", repo: "switch" as const }] : []),
  ];
  return (await chooseOne("用哪份清单？", rows, rows[0]!, "下一步", io))?.repo;
}

/** 登录 GitHub 并找到清单仓库；switchFirst：先换账号。不能继续时返回退出码 */
async function findGitHubKit(options: { yes: boolean; dryRun: boolean; canSwitch: boolean; switchFirst: boolean }, memo: NetCheckMemo, sys: Sys, io: CliIO): Promise<KitRepo | number> {
  const { yes, dryRun, canSwitch } = options;
  if (!(await withBusy(io, "正在检查网络…", () => ensureGitHubReachable(sys, memo, false)))) {
    io.err(formatGitHubCheckResult(memo.failure!, "kp sync"));
    return 1;
  }
  if (dryRun) {
    // 预览不改动本机，所以不装 gh、不登录
    if (!(await isGhLoggedIn(sys, memo.proxyUrl))) {
      io.err("还没有登录 GitHub，找不到你的清单。请先运行 kp sync，按提示登录。");
      return 1;
    }
  } else {
    const exitCode = await setUpGitHubAccess("kp sync", "读取清单要登录 GitHub", yes, memo, sys, io);
    if (exitCode !== undefined) return exitCode;
  }
  // 刚登录的就是要用的账号，不用再换
  let from: string | undefined;
  if (options.switchFirst && !memo.justLoggedIn) {
    const account = await currentAccount(sys, { proxyUrl: memo.proxyUrl });
    if (account.ok) await switchAccount((from = account.login), memo.proxyUrl, sys, io);
  }
  // 换账号时就是不用上次那份
  const last = options.switchFirst ? undefined : await readLastManifest(sys);
  for (;;) {
    const found = await withBusy(io, "正在查找你的清单…", () => findKitRepos(sys, { proxyUrl: memo.proxyUrl }));
    if (!found.ok) {
      io.err(`✗ ${found.message}`);
      return 1;
    }
    const { account, repos } = found;
    if (from !== undefined && account.login !== from) memo.switched = true;
    from = account.login;
    if (repos.length === 0) {
      io.err(
        [
          `账号 ${account.login} 下没有找到 kitport 清单${account.accessUnknown ? "，也可能是当前登录没有权限读取它" : ""}。`,
          canSwitch ? "第一次使用：运行 kp init。" : "清单在别的账号下：运行 gh auth login 换账号。第一次使用：运行 kp init。",
        ].join("\n"),
      );
      if (!canSwitch || !(await confirm("清单在别的账号下？换账号 [y/N] ", io, false))) return 1;
    } else {
      const picked = await pickKitRepo(repos, canSwitch && !memo.justLoggedIn, last, io);
      if (!picked) {
        // 不能提问时已经说明了怎么写
        if (io.isInteractive?.() === false) return 1;
        io.out(await cancelledText(memo, sys));
        return 0;
      }
      if (picked !== "switch") {
        io.out(`✓ 找到你的清单 ${picked.fullName}（${picked.updatedAt.slice(0, 10)} 更新）`);
        if (!picked.private) io.out("⚠ 这个仓库是公开的，任何人都能看到你的清单。建议在 GitHub 上改为私有。");
        return picked;
      }
    }
    await switchAccount(account.login, memo.proxyUrl, sys, io);
  }
}

/** 保存时间，按本机时区写到分钟；读不出来时为空 */
function savedTime({ savedAt }: KitBundle): string {
  const time = new Date(savedAt);
  if (Number.isNaN(time.getTime())) return "";
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${time.getFullYear()}-${pad(time.getMonth() + 1)}-${pad(time.getDate())} ${pad(time.getHours())}:${pad(time.getMinutes())}`;
}

const NEWER_KIT = "✗ 这个文件是新版 kp 保存的，运行 kp update 升级后再试。";
const WHICH_KIT = "请写明清单文件，例如 kp sync D:\\kitport.json；或先运行一次 kp sync 选择。";

/** 弹窗选清单文件；选错、选到比上次旧的时重新选。不能继续时返回退出码 */
async function chooseKitFile(last: KitBundle | undefined, dryRun: boolean, sys: Sys, io: CliIO): Promise<{ path: string; bundle: KitBundle } | number> {
  let title = "选择 kitport.json";
  for (let wrong = 0; wrong < 3; ) {
    const start = await readKitFileDir(sys);
    let path = await withBusy(io, "等待选择…", () => pickKitFile(sys, title, start));
    // 窗口弹不出来（如远程命令行），改成输入
    path ??= (await (io.ask ?? defaultAsk)("窗口没有弹出，请输入 kitport.json 的位置，回车取消：")).trim().replace(/^"(.*)"$/, "$1");
    if (path === "") {
      io.out(CANCELLED);
      return 0;
    }
    const bundle = await readBundle(sys, path);
    if (bundle === "newer") {
      io.err(NEWER_KIT);
      return 1;
    }
    if (!bundle) {
      wrong++;
      io.err("✗ 这不是 kp 保存的清单文件。");
      // 窗口会挡住终端，原因也写在窗口标题里
      title = "这不是 kp 保存的清单文件，请重新选择";
      continue;
    }
    // 不是同一份清单时，时间先后说明不了什么
    if (last && last.id === bundle.id && last.savedAt > bundle.savedAt) {
      const rows = [
        { name: "重新选择文件", detail: `上次用的是 ${savedTime(last)} 保存的`, use: false },
        { name: "仍然使用这份", detail: `${savedTime(bundle) || "不知道什么时候"} 保存`, use: true },
      ];
      const row = await chooseOne("这份清单比本机上次用的旧", rows, rows[0]!, "下一步", io);
      if (!row) {
        io.out(CANCELLED);
        return 0;
      }
      if (!row.use) {
        title = "选择 kitport.json";
        continue;
      }
    }
    if (!dryRun) await saveKitFileDir(sys, path.replace(/[\\/][^\\/]*$/, ""));
    return { path, bundle };
  }
  return 1;
}

/** kp sync 后面直接写的清单文件；用不了时说明并返回退出码 */
async function readGivenKit(arg: string, sys: Sys, io: CliIO): Promise<{ path: string; bundle: KitBundle } | number> {
  const path = resolvePath(arg);
  const bundle = await readBundle(sys, path);
  if (typeof bundle === "object") return { path, bundle };
  if (bundle === "newer") io.err(NEWER_KIT);
  else if (await sys.exists(path)) io.err(`✗ 这不是 kp 保存的清单文件：${path}\n自己写的清单用 kp apply 安装。`);
  else io.err(`✗ 找不到文件：${path}`);
  return 1;
}

/** kp sync：找到存好的清单，按它安装。日常的双向同步还没做 */
async function handleSync(args: string[], sys: Sys, io: CliIO): Promise<number> {
  const usage = "用法：kp sync [文件] [--dry-run] [--yes] [--dir 位置]";
  const { rest, dir } = takeDir(args);
  const [given, ...extra] = rest.filter((a) => !a.startsWith("-"));
  const unknown = [...rest.filter((a) => a.startsWith("-") && !["--dry-run", "--yes", "-y"].includes(a)), ...extra];
  if (unknown.length > 0) {
    io.err(`未知参数：${unknown.join(" ")}\n${usage}`);
    return 1;
  }
  const memo: NetCheckMemo = { recordsBefore: (await readInstalled(sys)).length };
  const yes = args.includes("--yes") || args.includes("-y");
  const dryRun = args.includes("--dry-run");
  const interactive = io.isInteractive?.() !== false && !yes;
  const canAskUser = interactive && !dryRun;
  const last = await readLastManifest(sys);
  const lastRepo = last !== undefined && isGitHubRef(last) ? last.slice("github:".length) : undefined;
  const lastBundle = last !== undefined && lastRepo === undefined ? await readBundle(sys, last) : undefined;

  let place: "file" | "github" | "account" = given !== undefined || lastBundle ? "file" : "github";
  if (interactive && given === undefined) {
    const rows = [
      { key: "file" as const, name: "文件", detail: "选择保存的 kitport.json" },
      { key: "github" as const, name: "GitHub", detail: lastRepo ?? "登录保存时用的账号" },
      // 换账号会改动 gh，预览时不提供
      ...(lastRepo !== undefined && !dryRun ? [{ key: "account" as const, name: "其他 GitHub 账号", detail: "" }] : []),
    ];
    const row = await chooseOne("清单保存在哪里？", rows, rows[lastRepo === undefined ? 0 : 1]!, "下一步", io);
    if (!row) {
      io.out(CANCELLED);
      return 0;
    }
    place = row.key;
  }

  let target: string;
  let source: string | KitBundle;
  if (place === "file") {
    const received = typeof lastBundle === "object" ? lastBundle : undefined;
    // 不能提问时用上次那份
    const found =
      given !== undefined
        ? await readGivenKit(given, sys, io)
        : interactive
          ? await chooseKitFile(received, dryRun, sys, io)
          : typeof lastBundle === "object"
            ? { path: last!, bundle: lastBundle }
            : undefined;
    if (found === undefined) {
      io.err("✗ 上次的清单是新版 kp 保存的，运行 kp update 升级后再试。");
      return 1;
    }
    if (typeof found === "number") return found;
    [target, source] = [found.path, found.bundle];
    const time = savedTime(found.bundle);
    io.out(`✓ 已读取 ${found.path.split(/[\\/]/).at(-1)}${time && `（${time} 保存）`}`);
    // 选文件时已经问过；直接写了路径的照用
    if (given !== undefined && received && received.id === found.bundle.id && received.savedAt > found.bundle.savedAt) io.out(`⚠ 这份清单比本机上次用的旧，上次用的是 ${savedTime(received)} 保存的。`);
  } else {
    // 没人能回答时，不为了找清单去装 gh
    if (yes && !dryRun && lastRepo === undefined && !(await isGhLoggedIn(sys, undefined))) {
      io.err(WHICH_KIT);
      return 1;
    }
    const repo = await findGitHubKit({ yes, dryRun, canSwitch: canAskUser, switchFirst: place === "account" }, memo, sys, io);
    if (typeof repo === "number") return repo;
    [target, source] = [`github:${repo.fullName}`, repo.fullName];
  }
  const kitPlace = typeof source === "string" ? target : bundlePlace(source);
  const synced = await readSyncedKit(sys, kitPlace);

  // 不能提问又没加 --yes 时，下面会说明并停下，不用看设置
  const canProceed = yes || dryRun || canAskUser;
  const settings =
    canProceed &&
    (await prepareSettings(sys, source, { proxyUrl: memo.proxyUrl, yes, dryRun }, {
      out: io.out,
      err: io.err,
      busy: (text, run) => withBusy(io, text, run),
      confirm: (prompt, fallback) => confirm(prompt, io, fallback),
      ask: (prompt, parse) => askUntilValid(prompt, parse, io),
      canPrompt: canAskUser,
      screen: io.screen,
    }));
  let restore: Restore | undefined;
  let asked = false;
  const sync: SyncContext = {
    memo,
    command: given === undefined ? "kp sync" : `kp sync ${quoteArg(given)}`,
    synced,
    hasSettings: Boolean(settings),
    skipped: [],
    installing: [],
    failedApps: [],
    place: kitPlace,
    askSettings: async () => {
      if (!settings || asked) return undefined;
      asked = true;
      const answer = await settings(sync);
      if (answer === "cancel") return answer;
      restore = answer;
      return undefined;
    },
  };
  const flags = [...rest.filter((a) => a.startsWith("-")), ...(dir !== undefined ? [`--dir=${dir}`] : [])];
  const exitCode = await handleApply([target, ...flags], sys, io, sync);
  if (!sync.cancelled && (await sync.askSettings()) === "cancel") {
    io.out(await cancelledText(memo, sys));
    sync.cancelled = true;
  }
  if (dryRun) return exitCode;
  if (typeof source !== "string") await keepKitFile(target, sync.cancelled || !sync.loaded ? undefined : source, last, sys, io);
  if (sync.cancelled) return exitCode;
  if (sync.failed && sync.kit !== undefined) {
    await saveSyncedKit(sys, { place: kitPlace, kit: sync.kit, ...(synced?.mine !== undefined && { mine: synced.mine }), synced: true, failed: sync.failed, settings: await settingsSyncedWith(sys, kitPlace) });
  }
  return (await restore?.(sync.failedApps)) ? 1 : exitCode;
}

/** 选的文件可能在「下载」里，之后会被删掉：在「文档」里留一份，以后 kp init 合并进这一份。取消时仍然用原来的 */
async function keepKitFile(path: string, bundle: KitBundle | undefined, last: string | undefined, sys: Sys, io: CliIO): Promise<void> {
  if (!bundle) return saveLastManifest(sys, last);
  const own = await kitFilePath(sys);
  if (own === path) return;
  try {
    const old = await readBundle(sys, own);
    // 新版 kp 存的看不懂，不能换掉
    if (old === "newer") return;
    // 本机的更新时不换掉
    if (typeof old !== "object" || old.savedAt <= bundle.savedAt) {
      const backup = await replaceKitFile(sys, own, await sys.readFile(path));
      if (backup) io.out(`「文档」里原来的清单有这份没有的内容，已备份为 ${backup.split(/[\\/]/).at(-1)}`);
    }
    await saveLastManifest(sys, own);
  } catch {
    // 写不进「文档」时继续用选的那份
  }
}

/** kp init --dry-run：在终端里选好后显示会生成的清单；不能勾选或加了 --all 时只列出扫描结果。都不保存 */
async function handleInitPreview(args: string[], sys: Sys, io: CliIO): Promise<number> {
  const unknown = args.filter((a) => a !== "--dry-run" && a !== "--all");
  if (unknown.length > 0) {
    io.err(`未知参数：${unknown.join(" ")}\n用法：kp init --dry-run [--all]`);
    return 1;
  }
  io.out("预览，不保存，也不改动本机。");
  const [scan, env, settings] = await withBusy(io, SCANNING, () => Promise.all([scanApps(sys), scanRuntimes(sys), readVaultHistory(sys).then((h) => scanSettings(sys, undefined, h))]));
  const settingsPart = settingsLines(settings, io.screen?.columns() ?? 100);
  if (settingsPart.length > 0) settingsPart.unshift("");
  if (io.screen && !args.includes("--all") && io.isInteractive?.() !== false) {
    const chosen = await chooseKit(scan, env, settings, sys, io.screen, await lastChoices(sys));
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
      return handleSync(rest, sys, io);
    default:
      io.err(`未知命令：${cmd}\n运行 kp help 查看用法。`);
      return 1;
  }
}

if (import.meta.main) {
  process.exit(await runCli(process.argv.slice(2)));
}
