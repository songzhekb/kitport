// M1 第 6 项：准备底层依赖（mise、gh、macOS Homebrew）并启用 mise（将 shims 目录加入用户 PATH）。
// 改动前先备份原 PATH / 配置文件，所有系统操作均通过 Sys 接口完成。
import { readRemovedMiseDir } from "./state.ts";
import { backupStamp, detectConflictingManagers, failureReason, joinFor, wingetFailure,
  wingetInstall, wingetInstallOk } from "./common.ts";
import { proxyEnvFor } from "./network.ts";
import { createProgressParser, InstallProgress, type ProgressSink } from "./progress.ts";
import type { ExecResult, Platform, Sys, UserEnvKind } from "./sys.ts";

export const WINDOWS_USER_ENV_KEY = "HKCU\\Environment";
export const SYSTEM_ENV_KEY = "HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment";

export interface DepsState {
  platform: Platform;
  wingetInstalled: boolean;
  brewInstalled: boolean;
  miseInstalled: boolean;
  ghInstalled: boolean;
  miseShimsDir: string;
  /** 已经设过 MISE_DATA_DIR（用户自己设的，或上次 kitport 设的），不再改 */
  miseDirCustomized?: boolean;
  /** Windows 用户级 PATH 原文（来自 HKCU\Environment\Path，不展开 %变量%） */
  userPath?: string;
  /** 用户级 PATH 的注册表类型；写回时必须保留，否则 %变量% 会失效 */
  userPathKind?: UserEnvKind;
  /** mise shims 目录是否已在持久化的用户 PATH / shell 配置中 */
  miseShimsEnabled: boolean;
  /** 运行 python 时碰到的是 Windows 自带的占位程序，而且调整用户 PATH 的顺序就能解决 */
  pythonBlocked: boolean;
  /** 本机检测到的已有版本管理器（只提示，不改动） */
  conflictingManagers: string[];
}

export interface DepsRequirements {
  needMise: boolean;
  needGh: boolean;
  needBrew?: boolean;
  /** 清单里有 python：被 Windows 自带的占位程序挡住时要处理 */
  needPython?: boolean;
  /** 开发环境装到哪里（如 D:\Dev\mise）；没有选其他盘时不传 */
  miseDataDir?: string;
}

export type DepsActionKind = "install-brew" | "set-mise-dir" | "install-mise" | "install-gh" | "enable-mise-shims" | "unblock-python";

export interface DepsAction {
  kind: DepsActionKind;
  label: string;
  /** 预计耗时或操作说明 */
  detail: string;
  /** 启用 shims 时的目标目录 */
  shimsDir?: string;
  /** set-mise-dir：开发环境的新位置 */
  dataDir?: string;
}

export interface DepsPlan {
  platform: Platform;
  /** 缺少前提包管理器（Windows 缺 winget），无法继续自动安装 */
  blocker?: string;
  actions: DepsAction[];
  /** 已经装好的依赖名称，用于向用户说明「已跳过」 */
  alreadyReady: string[];
  /** 检测到的已有版本管理器（如 nvm），只提示不改动 */
  conflictingManagers: string[];
  backupDir: string;
}

export interface DepsStepResult {
  action: DepsAction;
  status: "done" | "skipped" | "failed";
  error?: string;
  backupPath?: string;
  /** 这次真正装上的（不是本来就有的），记下来供 kp reset 使用 */
  fresh?: boolean;
  /** unblock-python：WindowsApps 原来排在哪一项前面（kp reset 恢复顺序时用） */
  movedFromBefore?: string;
}

export interface DepsExecutionResult {
  ok: boolean;
  results: DepsStepResult[];
  /** 只要安装了工具或改了 PATH，就建议打开新终端 */
  needNewTerminal: boolean;
}

function normalizePathEntry(p: string): string {
  // PATH 条目可能带引号，如 "C:\Program Files\x"
  return p.trim().replace(/^"(.*)"$/, "$1").trim().replace(/[\\/]+$/, "").toLowerCase();
}

/** --version 正常返回，或超时（命令存在但慢）都算已安装 */
function commandPresent(res: ExecResult): boolean {
  return !res.notFound && (res.exitCode === 0 || res.timedOut === true);
}

/** 展开 %变量%（找不到的变量原样保留） */
export function expandWindowsEnv(text: string, env: (name: string) => string | undefined): string {
  return text.replace(/%([^%;]+)%/g, (whole, name: string) => env(name) ?? whole);
}

/**
 * 判断 Windows PATH 字符串中是否已包含目标目录（忽略大小写和末尾斜杠）。
 * 传入 env 时会先展开条目里的 %变量%，这样 %LOCALAPPDATA%\mise\shims 也能认出来。
 */
export function pathContainsDir(
  pathValue: string | undefined,
  dir: string,
  env?: (name: string) => string | undefined,
): boolean {
  if (!pathValue) return false;
  const target = normalizePathEntry(dir);
  if (!target) return false;
  return pathValue
    .split(";")
    .map((entry) => normalizePathEntry(env ? expandWindowsEnv(entry, env) : entry))
    .some((entry) => entry === target);
}

/** 把目录追加到 Windows 用户级 PATH 末尾（幂等，不覆盖已有顺序，其他条目原样保留，包括 %变量%） */
export function appendWindowsPath(
  currentPath: string | undefined,
  dir: string,
  env?: (name: string) => string | undefined,
): { next: string; changed: boolean } {
  if (pathContainsDir(currentPath, dir, env)) {
    return { next: currentPath ?? "", changed: false };
  }
  const parts = (currentPath ?? "")
    .split(";")
    .map((p) => p.trim())
    .filter((p) => p !== "");
  parts.push(dir);
  return { next: parts.join(";"), changed: true };
}

/** mise 用这个变量决定把版本和 shims 放在哪里 */
export const MISE_DATA_DIR = "MISE_DATA_DIR";

/** 计算当前系统下 mise shims 目录路径 */
export function resolveMiseShimsDir(sys: Sys): string {
  const customDataDir = sys.env(MISE_DATA_DIR);
  if (customDataDir && customDataDir.trim() !== "") {
    return joinFor(sys.platform, customDataDir.trim(), "shims");
  }
  if (sys.platform === "windows") {
    const localAppData = sys.env("LOCALAPPDATA") ?? joinFor("windows", sys.homeDir, "AppData", "Local");
    return joinFor("windows", localAppData, "mise", "shims");
  }
  return joinFor(sys.platform, sys.homeDir, ".local", "share", "mise", "shims");
}

/** Windows 放应用执行别名的目录（winget 在这里，自带的假 python 也在这里） */
function windowsAppsDir(sys: Sys): string {
  return joinFor("windows", sys.env("LOCALAPPDATA") ?? joinFor("windows", sys.homeDir, "AppData", "Local"), "Microsoft", "WindowsApps");
}

/**
 * python 被 Windows 自带的占位程序挡住时怎么解决：
 * - apply：WindowsApps 在用户 PATH 里、排在 mise 前面，kp apply 可以把它移到后面
 * - terminal：顺序已经调好，只是当前终端还没更新
 * - manual：写在系统 PATH 里（改它要管理员权限），只能由用户关闭「应用执行别名」
 */
export type PlaceholderFix = "apply" | "terminal" | "manual";

export function placeholderFix(sys: Sys, userPath: string, systemPath: string): PlaceholderFix {
  const env = (n: string) => sys.env(n);
  const appsDir = windowsAppsDir(sys);
  const entries = userPath.split(";");
  const apps = entries.findIndex((e) => pathContainsDir(e, appsDir, env));
  if (apps < 0 || pathContainsDir(systemPath, appsDir, env)) return "manual";
  const shims = entries.findIndex((e) => pathContainsDir(e, resolveMiseShimsDir(sys), env));
  return shims >= 0 && shims < apps ? "terminal" : "apply";
}

/** 只认假的：真从微软商店装的 python 能正常显示版本，不动它 */
async function isPythonBlocked(sys: Sys): Promise<boolean> {
  if (sys.platform !== "windows") return false;
  const where = await sys.exec("where", ["python"], { cwd: sys.homeDir, timeoutMs: 5000 });
  const first = where.exitCode === 0 ? where.stdout.split(/\r?\n/)[0]!.trim() : "";
  if (!/[\\/]microsoft[\\/]windowsapps[\\/]/i.test(first)) return false;
  const version = await sys.exec("python", ["--version"], { cwd: sys.homeDir, timeoutMs: 10000 });
  if (version.exitCode === 0 || version.notFound || version.timedOut) return false;
  const [user, system] = await Promise.all([sys.readUserEnv("Path"), sys.readRegistryValue(SYSTEM_ENV_KEY, "Path")]);
  return placeholderFix(sys, user.value, String(system ?? "")) === "apply";
}

/** 终端是在设置或删除 MISE_DATA_DIR 之前打开的：以保存的为准，否则会装错、找错位置 */
async function loadMiseDataDir(sys: Sys): Promise<void> {
  if (sys.platform !== "windows") return;
  const current = sys.env(MISE_DATA_DIR)?.trim();
  // 用户在终端里另外设的不动，只去掉 kp reset 删掉的那个
  if (current && current !== (await readRemovedMiseDir(sys))) return;
  const saved = String((await sys.readRegistryValue(WINDOWS_USER_ENV_KEY, MISE_DATA_DIR)) ?? "").trim();
  if (current && !saved) sys.setEnv(MISE_DATA_DIR, undefined);
  if (saved) sys.setEnv(MISE_DATA_DIR, expandWindowsEnv(saved, (n) => sys.env(n)));
}

/** 检测本机依赖状态（只读，不改动电脑） */
export async function detectDepsState(sys: Sys): Promise<DepsState> {
  await loadMiseDataDir(sys);
  const miseShimsDir = resolveMiseShimsDir(sys);
  const [wingetRes, brewRes, miseRes, ghRes, userPathEnv, pythonBlocked] = await Promise.all([
    // 第一次运行或杀毒软件扫描时可能很慢：留 15 秒；超时也算已安装（命令是存在的），避免重复安装
    sys.platform === "windows" ? sys.exec("winget", ["--version"], { timeoutMs: 15000 }) : Promise.resolve(undefined),
    sys.platform === "macos" ? sys.exec("brew", ["--version"], { timeoutMs: 15000 }) : Promise.resolve(undefined),
    sys.exec("mise", ["--version"], { cwd: sys.homeDir, timeoutMs: 15000 }),
    sys.exec("gh", ["--version"], { timeoutMs: 15000 }),
    sys.platform === "windows" ? sys.readUserEnv("Path") : Promise.resolve(undefined),
    isPythonBlocked(sys),
  ]);

  const userPath = userPathEnv?.kind ? userPathEnv.value : undefined;
  let miseShimsEnabled = false;
  if (sys.platform === "windows") {
    miseShimsEnabled = pathContainsDir(userPath, miseShimsDir, (n) => sys.env(n));
  } else {
    const zshrc = joinFor(sys.platform, sys.homeDir, ".zshrc");
    if (await sys.exists(zshrc)) {
      const content = await sys.readFile(zshrc);
      miseShimsEnabled = content.includes(miseShimsDir) || content.includes("mise/shims") || content.includes("mise activate");
    }
    if (!miseShimsEnabled) {
      const envPath = sys.env("PATH") ?? "";
      miseShimsEnabled = envPath.split(":").some((p) => p.trim() === miseShimsDir);
    }
  }

  return {
    platform: sys.platform,
    wingetInstalled: wingetRes !== undefined && commandPresent(wingetRes),
    brewInstalled: brewRes !== undefined && commandPresent(brewRes),
    miseInstalled: commandPresent(miseRes),
    ghInstalled: commandPresent(ghRes),
    miseShimsDir,
    miseDirCustomized: Boolean(sys.env(MISE_DATA_DIR)?.trim()),
    userPath,
    userPathKind: userPathEnv?.kind,
    miseShimsEnabled,
    pythonBlocked,
    conflictingManagers: detectConflictingManagers(sys.env("PATH")),
  };
}

const shimsLabel = (platform: Platform, dir: string) =>
  platform === "windows" ? `把 ${dir} 加入用户 PATH` : `在 ~/.zshrc 中加入 ${dir}`;

/** 根据当前状态与需求生成依赖准备计划（纯函数） */
export function planDeps(state: DepsState, req: DepsRequirements, homeDir: string): DepsPlan {
  const backupDir = joinFor(state.platform, homeDir, ".kitport", "backups");
  const actions: DepsAction[] = [];
  const alreadyReady: string[] = [];

  const needInstallSomething = (req.needMise && !state.miseInstalled) || (req.needGh && !state.ghInstalled);

  if (state.platform === "windows" && needInstallSomething && !state.wingetInstalled) {
    return {
      platform: state.platform,
      blocker: "本机未检测到 winget，无法自动安装依赖。请先从 Microsoft Store 安装「应用安装程序（App Installer）」后重试。",
      actions: [],
      alreadyReady,
      conflictingManagers: state.conflictingManagers,
      backupDir,
    };
  }

  if (state.platform === "macos" && (req.needBrew || needInstallSomething)) {
    if (state.brewInstalled) {
      alreadyReady.push("Homebrew");
    } else {
      actions.push({
        kind: "install-brew",
        label: "Homebrew",
        detail: "macOS 软件包管理器，约 10～20 分钟，会请你输入一次电脑密码",
      });
    }
  }

  if (req.needGh) {
    if (state.ghInstalled) {
      alreadyReady.push("GitHub CLI (gh)");
    } else {
      actions.push({
        kind: "install-gh",
        label: "gh",
        detail: state.platform === "windows" ? "GitHub 官方命令行工具，可能需要管理员权限" : "GitHub 官方命令行工具",
      });
    }
  }

  if (req.needMise) {
    // 已有 mise 的电脑不换位置：换了以后，已经装好的版本就找不到了
    const dataDir =
      state.platform === "windows" && !state.miseInstalled && !state.miseDirCustomized ? req.miseDataDir : undefined;
    const shimsDir = dataDir ? joinFor("windows", dataDir, "shims") : state.miseShimsDir;
    if (dataDir) {
      actions.push({ kind: "set-mise-dir", label: `开发环境装到 ${dataDir}`, detail: "Node、Java 等都放在这里", dataDir });
    }

    if (state.miseInstalled) {
      alreadyReady.push("运行环境管理工具 (mise)");
    } else {
      actions.push({
        kind: "install-mise",
        label: "mise",
        detail: `版本管理工具${state.platform === "windows" ? "，可能需要管理员权限" : ""}`,
      });
    }

    // miseShimsEnabled 说的是默认位置，换了位置要重新加
    if (state.miseShimsEnabled && !dataDir) {
      alreadyReady.push("终端已能使用 kitport 安装的版本");
    } else {
      actions.push({
        kind: "enable-mise-shims",
        label: shimsLabel(state.platform, shimsDir),
        detail: "让装好的命令可以直接使用",
        shimsDir,
      });
    }

    if (req.needPython && state.pythonBlocked) {
      actions.push({
        kind: "unblock-python",
        label: "让 python 命令使用 kitport 安装的版本",
        detail: "避开 Windows 自带的假 python",
      });
    }
  }

  return {
    platform: state.platform,
    actions,
    alreadyReady,
    conflictingManagers: state.conflictingManagers,
    backupDir,
  };
}

function errorText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

export interface ExecuteDepsOptions {
  proxyUrl?: string;
  /** 和后面的安装共用一个进度，编号和百分比才是连续的；不传时不显示 */
  progress?: ProgressSink;
  now?: Date;
}

/** 准备工作里要安装的项数（改 PATH、换位置不算） */
export function countInstallActions(plan: DepsPlan): number {
  return plan.actions.filter((a) => a.kind.startsWith("install-")).length;
}

/** 按计划顺序执行依赖准备 */
export async function executeDepsPlan(
  plan: DepsPlan,
  sys: Sys,
  options: ExecuteDepsOptions = {},
): Promise<DepsExecutionResult> {
  const results: DepsStepResult[] = [];
  const proxyEnv = proxyEnvFor(options.proxyUrl);
  const stamp = backupStamp(options.now);
  const progress = options.progress ?? new InstallProgress(countInstallActions(plan));
  let miseInstallFailed = false;
  /** 这次设好的 MISE_DATA_DIR；没设成或已撤销时为空 */
  let miseDirStep: DepsStepResult | undefined;
  /** 计划换位置但没换成：shims 退回默认位置 */
  let miseDirDropped = false;

  /** 撤销 MISE_DATA_DIR；删不掉时保持已设置的状态，留下记录让 kp reset 处理 */
  const undoMiseDir = async (reason: string) => {
    if (!miseDirStep) return;
    try {
      await sys.removeUserEnv(MISE_DATA_DIR);
    } catch {
      return;
    }
    sys.setEnv(MISE_DATA_DIR, undefined);
    Object.assign(miseDirStep, { status: "skipped", error: reason, fresh: false });
    miseDirStep = undefined;
    miseDirDropped = true;
  };

  for (const action of plan.actions) {
    if (action.kind === "set-mise-dir") {
      const dir = action.dataDir!;
      try {
        await sys.writeUserEnv(MISE_DATA_DIR, dir, "String");
        sys.setEnv(MISE_DATA_DIR, dir);
        miseDirStep = { action, status: "done", fresh: true };
        results.push(miseDirStep);
      } catch (e) {
        miseDirDropped = true;
        // 超时的话可能其实已经写进去了，删一次，免得和实际安装位置不一致
        await sys.removeUserEnv(MISE_DATA_DIR).catch(() => {});
        results.push({ action, status: "failed", error: `没有设成，改用默认位置（${errorText(e)}）` });
      }
      continue;
    }

    if (action.kind === "install-brew") {
      // 未在真机验证（暂无 Mac）。安装脚本需要输入电脑密码，而这里 stdin 是关闭的：
      // 设 NONINTERACTIVE=1 让它在需要交互时直接失败，而不是一直卡住。第 8 项再改成在终端里交互运行
      progress.begin("Homebrew", "约 10～20 分钟");
      const res = await sys.exec(
        "/bin/bash",
        // 先下载到变量再交给 bash 执行（没有外层 shell，不能直接写 $(curl …) 当命令）
        ["-c", 'script="$(curl -fsSL https://raw.githubusercontent.com/Homebrew/install/HEAD/install.sh)" && /bin/bash -c "$script"'],
        { env: { ...proxyEnv, NONINTERACTIVE: "1" }, timeoutMs: 25 * 60 * 1000 },
      );
      if (res.exitCode !== 0) {
        const error = failureReason(res, 25 * 60 * 1000);
        progress.end(error);
        results.push({ action, status: "failed", error });
        // Homebrew 失败时，后续依赖 brew 的步骤也无法继续
        break;
      }
      progress.end();
      results.push({ action, status: "done", fresh: true });
      // Apple 芯片上 /opt/homebrew/bin 不在当前进程的 PATH 里，刷新后接下来的 brew install 才能找到 brew
      await sys.refreshPath();
      continue;
    }

    if (action.kind === "install-gh" || action.kind === "install-mise") {
      const isGh = action.kind === "install-gh";
      const timeoutMs = 5 * 60 * 1000;
      progress.begin(isGh ? "gh" : "mise");
      const parse = createProgressParser();
      const onOutput = (chunk: string) => progress.update(parse(chunk));
      // winget 不读 HTTPS_PROXY（用系统代理），传 proxyEnv 只对 brew 有效
      const res =
        plan.platform === "windows"
          ? await wingetInstall(sys, isGh ? "GitHub.cli" : "jdx.mise", {
              userScope: true,
              onElevate: () => progress.note("需要管理员权限：接下来会弹出 Windows 授权窗口，请选「是」"),
              onOutput,
              env: proxyEnv,
              timeoutMs,
            })
          : await sys.exec("brew", ["install", isGh ? "gh" : "mise"], { env: proxyEnv, timeoutMs, onOutput });

      if (plan.platform === "windows" ? wingetInstallOk(res) : res.exitCode === 0) {
        progress.end();
        results.push({ action, status: "done", fresh: res.exitCode === 0 });
        // 其实早就装过 mise（只是当前终端找不到）：和「已有 mise 的电脑」一样不换位置
        if (!isGh && res.exitCode !== 0) await undoMiseDir("本机已有 mise，位置不变");
      } else {
        if (!isGh) {
          miseInstallFailed = true;
          await undoMiseDir("mise 没装成功");
        }
        const error = plan.platform === "windows" ? wingetFailure(res, timeoutMs) : failureReason(res, timeoutMs);
        progress.end(error);
        results.push({ action, status: "failed", error });
      }
      continue;
    }

    if (action.kind === "enable-mise-shims") {
      const shimsDir = miseDirDropped ? resolveMiseShimsDir(sys) : (action.shimsDir ?? resolveMiseShimsDir(sys));
      const shimsAction = miseDirDropped ? { ...action, shimsDir, label: shimsLabel(plan.platform, shimsDir) } : action;
      if (miseInstallFailed) {
        results.push({ action: shimsAction, status: "skipped", error: "mise 没装成功，没有修改 PATH" });
        continue;
      }
      if (plan.platform === "windows") {
        const { status, error, backupPath } = await updateUserPath(sys, plan.backupDir, stamp, (current) =>
          appendWindowsPath(current, shimsDir, (n) => sys.env(n)).next,
        );
        results.push({ action: shimsAction, status, error, backupPath, fresh: status === "done" });
      } else {
        const zshrc = joinFor(plan.platform, sys.homeDir, ".zshrc");
        let backupPath: string | undefined;
        try {
          const existed = await sys.exists(zshrc);
          const current = existed ? await sys.readFile(zshrc) : "";
          if (current.includes(shimsDir) || current.includes("mise/shims")) {
            results.push({ action, status: "skipped" });
            continue;
          }
          if (existed) {
            const target = joinFor(plan.platform, plan.backupDir, `zshrc-${stamp}.bak`);
            await sys.writeFile(target, current);
            backupPath = target;
          }
          const line = `export PATH="${shimsDir}:$PATH" # added by kitport`;
          const next = current.endsWith("\n") || current === "" ? `${current}${line}\n` : `${current}\n${line}\n`;
          await sys.writeFile(zshrc, next);
          results.push({ action, status: "done", backupPath, fresh: true });
        } catch (e) {
          results.push({ action, status: "failed", backupPath, error: `修改 ~/.zshrc 失败：${errorText(e)}` });
        }
      }
      continue;
    }

    if (action.kind === "unblock-python") {
      if (miseInstallFailed) {
        results.push({ action, status: "skipped", error: "mise 没装成功，没有修改 PATH" });
        continue;
      }
      let movedFromBefore: string | undefined;
      const { status, error, backupPath } = await updateUserPath(sys, plan.backupDir, stamp, (current) => {
        // 移动 WindowsApps，而不是把 mise 提前：其他目录（如 nvm）之间的先后不变
        const entries = current.split(";").filter((e) => e.trim() !== "");
        const isApps = (e: string) => pathContainsDir(e, windowsAppsDir(sys), (n) => sys.env(n));
        const at = entries.findIndex(isApps);
        if (at < 0 || at === entries.length - 1) return current;
        movedFromBefore = entries.slice(at + 1).find((e) => !isApps(e));
        return [...entries.filter((e) => !isApps(e)), entries[at]!].join(";");
      });
      results.push({ action, status, error, backupPath, fresh: status === "done", movedFromBefore });
    }
  }

  const ok = results.every((r) => r.status !== "failed");
  const needNewTerminal = results.some((r) => r.status === "done");
  return { ok, results, needNewTerminal };
}

/** 备份用户 PATH，文件里写明恢复方法；PATH 原文在最后一行 */
async function backupUserPath(sys: Sys, backupPath: string, value: string, kind: UserEnvKind): Promise<void> {
  await sys.writeFile(
    backupPath,
    [
      "# kitport 备份：修改前的用户环境变量 Path",
      `# 注册表类型：${kind}（${kind === "ExpandString" ? "REG_EXPAND_SZ" : "REG_SZ"}）`,
      "# 恢复方法：在 PowerShell 中运行（把 <本文件> 换成这个文件的路径）",
      `#   $v = (Get-Content '<本文件>' -Encoding UTF8)[-1]; [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Environment', $true).SetValue('Path', $v, '${kind}')`,
      value,
      "",
    ].join("\n"),
  );
}

/**
 * 修改用户 PATH：写入前重新读一次（不展开 %变量%，保留注册表类型），先备份，备份不了就不改。
 * 一次运行可能改几次，每次的备份用不同的文件名，不覆盖最早的那份。
 */
async function updateUserPath(
  sys: Sys,
  backupDir: string,
  stamp: string,
  change: (current: string) => string,
): Promise<{ status: "done" | "skipped" | "failed"; error?: string; backupPath?: string }> {
  let current: string;
  let kind: UserEnvKind;
  try {
    const env = await sys.readUserEnv("Path");
    current = env.value;
    // 用户 PATH 不存在时新建为 ExpandString（Windows 默认的类型）
    kind = env.kind ?? "ExpandString";
  } catch (e) {
    return { status: "failed", error: `读取用户 PATH 失败：${errorText(e)}` };
  }
  const next = change(current);
  if (next === current) return { status: "skipped" };

  let backupPath = joinFor("windows", backupDir, `user-path-${stamp}.txt`);
  try {
    for (let n = 2; await sys.exists(backupPath); n++) backupPath = joinFor("windows", backupDir, `user-path-${stamp}-${n}.txt`);
    await backupUserPath(sys, backupPath, current, kind);
  } catch (e) {
    return { status: "failed", error: `备份用户 PATH 失败，没有修改：${errorText(e)}` };
  }
  try {
    await sys.writeUserEnv("Path", next, kind);
    return { status: "done", backupPath };
  } catch (e) {
    return { status: "failed", backupPath, error: `写入用户 PATH 失败：${errorText(e)}` };
  }
}

/** 撤销 unblock-python：把 WindowsApps 放回原来那一项（before）的前面；那一项已经不在时不改 */
export async function restoreWindowsAppsOrder(
  sys: Sys,
  backupDir: string,
  stamp: string,
  before: string,
): Promise<{ error?: string; backupPath?: string }> {
  return updateUserPath(sys, backupDir, stamp, (current) => {
    const entries = current.split(";");
    const at = entries.findIndex((e) => pathContainsDir(e, windowsAppsDir(sys), (n) => sys.env(n)));
    if (at < 0 || !entries.includes(before)) return current;
    const [apps] = entries.splice(at, 1);
    entries.splice(entries.indexOf(before), 0, apps!);
    return entries.join(";");
  });
}

/** 从用户 PATH（macOS：~/.zshrc 里 kitport 加的那一行）去掉 mise shims 目录，改动前先备份；其他内容原样保留 */
export async function removeShimsFromPath(
  sys: Sys,
  backupDir: string,
  stamp: string,
): Promise<{ error?: string; backupPath?: string }> {
  const shimsDir = resolveMiseShimsDir(sys);
  let backupPath: string | undefined;
  try {
    if (sys.platform === "windows") {
      return await updateUserPath(sys, backupDir, stamp, (current) =>
        current.split(";").filter((entry) => !pathContainsDir(entry, shimsDir, (n) => sys.env(n))).join(";"),
      );
    } else {
      const zshrc = joinFor(sys.platform, sys.homeDir, ".zshrc");
      if (!(await sys.exists(zshrc))) return {};
      const current = await sys.readFile(zshrc);
      const next = current.split("\n").filter((l) => !(l.includes(shimsDir) && l.includes("# added by kitport"))).join("\n");
      if (next === current) return { error: "~/.zshrc 里没有 kitport 加的设置，请手动检查" };
      const target = joinFor(sys.platform, backupDir, `zshrc-${stamp}.bak`);
      await sys.writeFile(target, current);
      backupPath = target;
      await sys.writeFile(zshrc, next);
    }
    return { backupPath };
  } catch (e) {
    return { backupPath, error: errorText(e) };
  }
}

/** 从 PATH 里去掉 kp 自己的那一条（安装脚本加的），改动前先备份；mise 的和其他内容原样保留 */
export async function removeKpFromPath(sys: Sys, binDir: string, backupDir: string, stamp: string): Promise<{ error?: string }> {
  if (sys.platform === "windows") {
    const { error } = await updateUserPath(sys, backupDir, stamp, (current) =>
      current.split(";").filter((entry) => !pathContainsDir(entry, binDir, (n) => sys.env(n))).join(";"),
    );
    return error ? { error } : {};
  }
  try {
    const zshrc = joinFor(sys.platform, sys.env("ZDOTDIR") || sys.homeDir, ".zshrc");
    if (await sys.exists(zshrc)) {
      const current = await sys.readFile(zshrc);
      const next = current.split("\n").filter((l) => !(l.includes(`"${binDir}:`) && l.includes("# added by kitport"))).join("\n");
      if (next !== current) {
        await sys.writeFile(joinFor(sys.platform, backupDir, `zshrc-${stamp}.bak`), current);
        await sys.writeFile(zshrc, next);
      }
    }
    await sys.removeFile(joinFor(sys.platform, sys.homeDir, ".config", "fish", "conf.d", "kitport.fish"));
    return {};
  } catch (e) {
    return { error: errorText(e) };
  }
}

/** 准备工作里没成功的项目；都成功时为空（安装结果在进度里已经显示过） */
export function formatDepsProblems(execResult: DepsExecutionResult): string {
  return execResult.results
    .flatMap((r) => {
      if (r.status === "failed") return [`✗ ${r.action.label}：${r.error ?? "失败"}`];
      // 有 error 表示是因为前一步失败才跳过的，不是「已经设好了」
      if (r.status === "skipped" && r.error) return [`— ${r.action.label}：没有执行（${r.error}）`];
      return [];
    })
    .join("\n");
}
