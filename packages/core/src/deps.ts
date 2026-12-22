// M1 第 6 项：准备底层依赖（mise、gh、macOS Homebrew）并启用 mise（将 shims 目录加入用户 PATH）。
// 改动前先备份原 PATH / 配置文件，所有系统操作均通过 Sys 接口完成。
import { backupStamp, detectConflictingManagers, failureReason, joinFor, wingetInstallOk, withElapsed } from "./common.ts";
import { proxyEnvFor } from "./network.ts";
import type { ExecResult, Platform, Sys, UserEnvKind } from "./sys.ts";

export const WINDOWS_USER_ENV_KEY = "HKCU\\Environment";

export interface DepsState {
  platform: Platform;
  wingetInstalled: boolean;
  brewInstalled: boolean;
  miseInstalled: boolean;
  ghInstalled: boolean;
  miseShimsDir: string;
  /** Windows 用户级 PATH 原文（来自 HKCU\Environment\Path，不展开 %变量%） */
  userPath?: string;
  /** 用户级 PATH 的注册表类型；写回时必须保留，否则 %变量% 会失效 */
  userPathKind?: UserEnvKind;
  /** mise shims 目录是否已在持久化的用户 PATH / shell 配置中 */
  miseShimsEnabled: boolean;
  /** 本机检测到的已有版本管理器（只提示，不改动） */
  conflictingManagers: string[];
}

export interface DepsRequirements {
  needMise: boolean;
  needGh: boolean;
  needBrew?: boolean;
}

export type DepsActionKind = "install-brew" | "install-mise" | "install-gh" | "enable-mise-shims";

export interface DepsAction {
  kind: DepsActionKind;
  label: string;
  /** 预计耗时或操作说明 */
  detail: string;
  /** 启用 shims 时的目标目录 */
  shimsDir?: string;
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

/** 计算当前系统下 mise shims 目录路径 */
export function resolveMiseShimsDir(sys: Sys): string {
  const customDataDir = sys.env("MISE_DATA_DIR");
  if (customDataDir && customDataDir.trim() !== "") {
    return joinFor(sys.platform, customDataDir.trim(), "shims");
  }
  if (sys.platform === "windows") {
    const localAppData = sys.env("LOCALAPPDATA") ?? joinFor("windows", sys.homeDir, "AppData", "Local");
    return joinFor("windows", localAppData, "mise", "shims");
  }
  return joinFor(sys.platform, sys.homeDir, ".local", "share", "mise", "shims");
}

/** 检测本机依赖状态（只读，不改动电脑） */
export async function detectDepsState(sys: Sys): Promise<DepsState> {
  const miseShimsDir = resolveMiseShimsDir(sys);
  const [wingetRes, brewRes, miseRes, ghRes, userPathEnv] = await Promise.all([
    // 第一次运行或杀毒软件扫描时可能很慢：留 15 秒；超时也算已安装（命令是存在的），避免重复安装
    sys.platform === "windows" ? sys.exec("winget", ["--version"], { timeoutMs: 15000 }) : Promise.resolve(undefined),
    sys.platform === "macos" ? sys.exec("brew", ["--version"], { timeoutMs: 15000 }) : Promise.resolve(undefined),
    sys.exec("mise", ["--version"], { cwd: sys.homeDir, timeoutMs: 15000 }),
    sys.exec("gh", ["--version"], { timeoutMs: 15000 }),
    sys.platform === "windows" ? sys.readUserEnv("Path") : Promise.resolve(undefined),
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
    userPath,
    userPathKind: userPathEnv?.kind,
    miseShimsEnabled,
    conflictingManagers: detectConflictingManagers(sys.env("PATH")),
  };
}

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
        label: "安装 Homebrew（macOS 软件包管理器）",
        detail: "首次安装需下载 Xcode 命令行工具，约 10～20 分钟，中途会请你输入一次电脑密码",
      });
    }
  }

  if (req.needGh) {
    if (state.ghInstalled) {
      alreadyReady.push("GitHub CLI (gh)");
    } else {
      actions.push({
        kind: "install-gh",
        label: "安装 GitHub CLI (gh)",
        detail: `约 15～30 秒（用于登录 GitHub 与读取私有清单）${state.platform === "windows" ? "，可能会弹出管理员授权窗口" : ""}`,
      });
    }
  }

  if (req.needMise) {
    if (state.miseInstalled) {
      alreadyReady.push("运行环境管理工具 (mise)");
    } else {
      actions.push({
        kind: "install-mise",
        label: "安装运行环境管理工具 (mise)",
        detail: "约 15～30 秒（用于安装和固定 Node / Java / Python 等版本）",
      });
    }

    if (state.miseShimsEnabled) {
      alreadyReady.push("终端已能使用 kitport 安装的版本");
    } else {
      actions.push({
        kind: "enable-mise-shims",
        label:
          state.platform === "windows"
            ? `把 ${state.miseShimsDir} 加入用户 PATH`
            : `在 ~/.zshrc 中加入 ${state.miseShimsDir}`,
        detail: `改动前会先把原设置备份到 ${backupDir}（不会覆盖已有顺序）`,
        shimsDir: state.miseShimsDir,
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
  onProgress?: (message: string) => void;
  /** 安装过程中每秒更新的已用时间；undefined 表示清除 */
  onTick?: (text: string | undefined) => void;
  now?: Date;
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
  const exec: Sys["exec"] = (...args) => withElapsed(options.onTick, () => sys.exec(...args));
  let miseInstallFailed = false;

  for (const action of plan.actions) {
    options.onProgress?.(`正在准备：${action.label}…`);

    if (action.kind === "install-brew") {
      // 未在真机验证（暂无 Mac）。安装脚本需要输入电脑密码，而这里 stdin 是关闭的：
      // 设 NONINTERACTIVE=1 让它在需要交互时直接失败，而不是一直卡住。第 8 项再改成在终端里交互运行
      const res = await exec(
        "/bin/bash",
        // 先下载到变量再交给 bash 执行（没有外层 shell，不能直接写 $(curl …) 当命令）
        ["-c", 'script="$(curl -fsSL https://raw.githubusercontent.com/Homebrew/install/HEAD/install.sh)" && /bin/bash -c "$script"'],
        { env: { ...proxyEnv, NONINTERACTIVE: "1" }, timeoutMs: 25 * 60 * 1000 },
      );
      if (res.exitCode !== 0) {
        results.push({ action, status: "failed", error: failureReason(res, 25 * 60 * 1000) });
        // Homebrew 失败时，后续依赖 brew 的步骤也无法继续
        break;
      }
      results.push({ action, status: "done" });
      // Apple 芯片上 /opt/homebrew/bin 不在当前进程的 PATH 里，刷新后接下来的 brew install 才能找到 brew
      await sys.refreshPath();
      continue;
    }

    if (action.kind === "install-gh" || action.kind === "install-mise") {
      const isGh = action.kind === "install-gh";
      // winget 不读 HTTPS_PROXY（用系统代理），传 proxyEnv 只对 brew 有效
      const res =
        plan.platform === "windows"
          ? await exec(
              "winget",
              [
                "install",
                "--id",
                isGh ? "GitHub.cli" : "jdx.mise",
                "-e",
                "--silent",
                "--accept-package-agreements",
                "--accept-source-agreements",
              ],
              { env: proxyEnv, timeoutMs: 5 * 60 * 1000 },
            )
          : await exec("brew", ["install", isGh ? "gh" : "mise"], {
              env: proxyEnv,
              timeoutMs: 5 * 60 * 1000,
            });

      const ok = plan.platform === "windows" ? wingetInstallOk(res) : res.exitCode === 0;
      if (!ok) {
        if (!isGh) miseInstallFailed = true;
        results.push({
          action,
          status: "failed",
          error: failureReason(res, 5 * 60 * 1000),
        });
      } else {
        results.push({ action, status: "done" });
      }
      continue;
    }

    if (action.kind === "enable-mise-shims") {
      if (miseInstallFailed) {
        results.push({ action, status: "skipped", error: "mise 没装成功，没有修改 PATH" });
        continue;
      }
      const shimsDir = action.shimsDir ?? resolveMiseShimsDir(sys);
      if (plan.platform === "windows") {
        // 写入前重新读一次（不展开 %变量%，并读出注册表类型），其他条目原样保留
        let current: string;
        let kind: UserEnvKind;
        try {
          const env = await sys.readUserEnv("Path");
          current = env.value;
          // 用户 PATH 不存在时新建为 ExpandString（Windows 默认的类型）
          kind = env.kind ?? "ExpandString";
        } catch (e) {
          results.push({ action, status: "failed", error: `读取用户 PATH 失败：${errorText(e)}` });
          continue;
        }
        const { next, changed } = appendWindowsPath(current, shimsDir, (n) => sys.env(n));
        if (!changed) {
          results.push({ action, status: "skipped" });
          continue;
        }
        const backupPath = joinFor("windows", plan.backupDir, `user-path-${stamp}.txt`);
        try {
          await sys.writeFile(
            backupPath,
            [
              "# kitport 备份：修改前的用户环境变量 Path",
              `# 注册表类型：${kind}（${kind === "ExpandString" ? "REG_EXPAND_SZ" : "REG_SZ"}）`,
              "# 恢复方法：在 PowerShell 中运行（把 <本文件> 换成这个文件的路径）",
              `#   $v = (Get-Content '<本文件>' -Encoding UTF8)[-1]; [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Environment', $true).SetValue('Path', $v, '${kind}')`,
              current,
              "",
            ].join("\n"),
          );
        } catch (e) {
          // 备份不了就不改
          results.push({ action, status: "failed", error: `备份用户 PATH 失败，没有修改：${errorText(e)}` });
          continue;
        }

        try {
          await sys.writeUserEnv("Path", next, kind);
          results.push({ action, status: "done", backupPath });
        } catch (e) {
          results.push({
            action,
            status: "failed",
            backupPath,
            error: `写入用户 PATH 失败：${errorText(e)}`,
          });
        }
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
          results.push({ action, status: "done", backupPath });
        } catch (e) {
          results.push({ action, status: "failed", backupPath, error: `修改 ~/.zshrc 失败：${errorText(e)}` });
        }
      }
    }
  }

  const ok = results.every((r) => r.status !== "failed");
  const needNewTerminal = results.some((r) => r.status === "done");
  return { ok, results, needNewTerminal };
}

/** 格式化依赖准备计划，用于在确认前展示给用户 */
export function formatDepsPlan(plan: DepsPlan): string {
  const lines: string[] = [];
  if (plan.blocker) {
    lines.push(`✗ ${plan.blocker}`);
    return lines.join("\n");
  }
  if (plan.actions.length === 0) {
    lines.push(`✓ 依赖已就绪（${plan.alreadyReady.join("、")}），跳过准备步骤。`);
    return lines.join("\n");
  }

  lines.push("即将准备以下依赖：");
  for (const action of plan.actions) {
    lines.push(`  · ${action.label}`);
    lines.push(`    ${action.detail}`);
  }

  if (plan.alreadyReady.length > 0) {
    lines.push("");
    lines.push(`已就绪（跳过）：${plan.alreadyReady.join("、")}`);
  }

  if (plan.conflictingManagers.length > 0) {
    lines.push("");
    lines.push(
      `提示：本机已有 ${plan.conflictingManagers.join("、")}，kitport 不会改动它。装完后会检查实际用到的版本，和清单不同时会提醒你。`,
    );
  }

  return lines.join("\n");
}

/** 格式化依赖准备的执行结果 */
export function formatDepsExecutionResult(
  execResult: DepsExecutionResult,
  options: { newTerminalHint?: boolean } = {},
): string {
  const lines: string[] = [];
  for (const r of execResult.results) {
    if (r.status === "done") {
      lines.push(`  ✓ ${r.action.label}`);
      if (r.backupPath) lines.push(`      原配置已备份到：${r.backupPath}`);
    } else if (r.status === "skipped") {
      // 有 error 表示是因为前一步失败才跳过的，不是「已经设好了」
      lines.push(r.error ? `  — ${r.action.label}：没有执行（${r.error}）` : `  — ${r.action.label}（已存在，跳过）`);
    } else {
      lines.push(`  ✗ ${r.action.label}：${r.error ?? "失败"}`);
      if (r.backupPath) lines.push(`      原配置已备份到：${r.backupPath}`);
    }
  }

  if (execResult.needNewTerminal && options.newTerminalHint !== false) {
    lines.push("");
    lines.push("⚠ 已更新安装或环境路径，请打开一个新的终端窗口使新命令生效。");
  }

  return lines.join("\n");
}
