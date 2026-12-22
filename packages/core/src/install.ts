// M1 第 7 项：按安装计划真正安装（kp apply 不加 --dry-run）。
// - 软件：winget / brew 按顺序逐个安装（Windows Installer 同一时间只允许一个 MSI 安装）
// - 运行环境：mise install 装齐清单里的所有版本，再用 mise use -g 把第一个设为全局默认
// - 命令行工具：mise use -g 安装并设为全局默认
// - 一项失败不影响其他项；重新运行时会重新扫描，已经装好的自动跳过（中断后接着装）
// 暂未做（要先在真机上实测 winget 的行为）：Windows 只授权一次、先并行下载再逐个安装。
import type { ApplyPlan } from "./apply.ts";
import { backupStamp, failureReason, joinFor, platformLabel, shortSource, wingetInstallOk, withElapsed } from "./common.ts";
import { proxyEnvFor } from "./network.ts";
import type { Sys } from "./sys.ts";

export type InstallStepKind = "package" | "runtime" | "tool";

export interface InstallStep {
  kind: InstallStepKind;
  /** 显示名称，如 git、node、npm:@salesforce/cli */
  name: string;
  /** 补充说明，如 winget: Git.Git、22.11.0 */
  detail: string;
}

export interface InstallStepResult {
  step: InstallStep;
  status: "done" | "failed";
  durationMs: number;
  error?: string;
}

export interface InstallResult {
  ok: boolean;
  results: InstallStepResult[];
  /** 本来就装好了、这次没动的项数 */
  alreadyInstalled: number;
  /** 当前系统不适用的软件 ID */
  unsupported: string[];
  /** 改 mise 全局配置前的备份位置 */
  miseConfigBackup?: string;
}

export interface ExecuteInstallOptions {
  proxyUrl?: string;
  /** 进度提示（每一步开始和结束各一行） */
  onProgress?: (line: string) => void;
  /** 安装过程中每秒更新的已用时间；undefined 表示清除 */
  onTick?: (text: string | undefined) => void;
  /** 备份目录，默认 ~/.kitport/backups */
  backupDir?: string;
  now?: Date;
  /** 前面准备依赖时 mise 没装成功：运行环境和工具直接记为失败，原因用这句话 */
  miseUnavailable?: string;
}

const PACKAGE_TIMEOUT_MS = 20 * 60 * 1000;
/** JDK 约 200MB，按慢速网络留足时间 */
const MISE_TIMEOUT_MS = 30 * 60 * 1000;

/** mise 全局配置文件位置（MISE_GLOBAL_CONFIG_FILE → MISE_CONFIG_DIR → XDG_CONFIG_HOME → ~/.config） */
export function miseGlobalConfigPath(sys: Sys): string {
  const custom = sys.env("MISE_GLOBAL_CONFIG_FILE");
  if (custom && custom.trim() !== "") return custom.trim();
  const configDir = sys.env("MISE_CONFIG_DIR")?.trim();
  if (configDir) return joinFor(sys.platform, configDir, "config.toml");
  const base = sys.env("XDG_CONFIG_HOME")?.trim() || joinFor(sys.platform, sys.homeDir, ".config");
  return joinFor(sys.platform, base, "mise", "config.toml");
}

/** 从计划里列出要做的安装步骤（顺序：软件 → 运行环境 → 命令行工具） */
export function listInstallSteps(plan: ApplyPlan): InstallStep[] {
  const steps: InstallStep[] = [];
  for (const p of plan.packages) {
    if (p.status === "install" && p.installer) {
      steps.push({ kind: "package", name: p.id, detail: `${p.installer.kind}: ${p.installer.name}` });
    }
  }
  for (const r of plan.runtimes) {
    if (r.status !== "installed") steps.push({ kind: "runtime", name: r.name, detail: r.wanted.join(", ") });
  }
  for (const t of plan.tools) {
    if (t.status !== "installed") steps.push({ kind: "tool", name: t.name, detail: t.wanted });
  }
  return steps;
}

/** 按计划安装（会改动电脑：调用前必须已经让用户确认过） */
export async function executeInstallPlan(
  plan: ApplyPlan,
  sys: Sys,
  options: ExecuteInstallOptions = {},
): Promise<InstallResult> {
  const steps = listInstallSteps(plan);
  const results: InstallStepResult[] = [];
  const proxyEnv = proxyEnvFor(options.proxyUrl);
  const width = String(steps.length).length;
  const stamp = backupStamp(options.now);
  const backupDir = options.backupDir ?? joinFor(sys.platform, sys.homeDir, ".kitport", "backups");
  const exec: Sys["exec"] = (...args) => withElapsed(options.onTick, () => sys.exec(...args));
  let miseConfigBackup: string | undefined;
  // mise 固定在主目录运行：项目目录的 .mise.toml 可能未被信任（mise 会拒绝执行），或固定了别的版本
  const miseOpts = { cwd: sys.homeDir, env: proxyEnv, timeoutMs: MISE_TIMEOUT_MS };

  // 刚装好的 mise / winget 可能还不在当前进程的 PATH 里：找不到时刷新一次 PATH 再试
  const ensureCommand = async (command: string): Promise<boolean> => {
    const probe = () => sys.exec(command, ["--version"], { cwd: sys.homeDir, timeoutMs: 15000 });
    if (!(await probe()).notFound) return true;
    await sys.refreshPath();
    return !(await probe()).notFound;
  };
  const available = new Map<string, boolean>();
  const has = async (command: string) => {
    if (!available.has(command)) available.set(command, await ensureCommand(command));
    return available.get(command)!;
  };

  const backupMiseConfig = async () => {
    if (miseConfigBackup !== undefined) return;
    const configPath = miseGlobalConfigPath(sys);
    if (!(await sys.exists(configPath))) {
      miseConfigBackup = ""; // 原来没有全局配置，不需要备份
      return;
    }
    const target = joinFor(sys.platform, backupDir, `mise-config-${stamp}.toml`);
    await sys.writeFile(target, await sys.readFile(configPath));
    miseConfigBackup = target;
  };

  for (const [i, step] of steps.entries()) {
    const tag = `[${String(i + 1).padStart(width)}/${steps.length}]`;
    options.onProgress?.(`${tag} 正在安装 ${step.name}（${step.detail}）…`);
    const started = performance.now();
    const finish = (status: "done" | "failed", error?: string) => {
      const durationMs = Math.round(performance.now() - started);
      results.push({ step, status, durationMs, error });
      const secs = Math.max(1, Math.round(durationMs / 1000));
      options.onProgress?.(
        status === "done" ? `${tag} ${step.name} ✓（${secs} 秒）` : `${tag} ${step.name} ✗ ${error ?? "失败"}`,
      );
    };

    if (step.kind === "package") {
      const pkg = plan.packages.find((p) => p.id === step.name)!;
      const installer = pkg.installer!;
      const command = installer.kind === "winget" ? "winget" : "brew";
      if (!(await has(command))) {
        finish("failed", `找不到 ${command}`);
        continue;
      }
      const args =
        installer.kind === "winget"
          ? ["install", "--id", installer.name, "-e", "--silent", "--accept-package-agreements", "--accept-source-agreements"]
          : installer.kind === "cask"
            ? ["install", "--cask", installer.name]
            : ["install", installer.name];
      // winget 不读 HTTPS_PROXY（用系统代理），传 proxyEnv 只对 brew 有效
      const res = await exec(command, args, { env: proxyEnv, timeoutMs: PACKAGE_TIMEOUT_MS });
      if (installer.kind === "winget" ? wingetInstallOk(res) : res.exitCode === 0) finish("done");
      else finish("failed", failureReason(res, PACKAGE_TIMEOUT_MS));
      continue;
    }

    // 运行环境、命令行工具都交给 mise
    if (options.miseUnavailable) {
      finish("failed", options.miseUnavailable);
      continue;
    }
    if (!(await has("mise"))) {
      finish("failed", "找不到 mise（如果刚装好，请打开新终端后重新运行）");
      continue;
    }
    try {
      await backupMiseConfig();
    } catch (e) {
      finish("failed", `备份运行环境的全局配置失败，没有改动：${e instanceof Error ? e.message : String(e)}`);
      continue;
    }

    if (step.kind === "runtime") {
      const rt = plan.runtimes.find((r) => r.name === step.name)!;
      const specs = rt.wanted.map((v) => `${rt.name}@${v}`);
      const install = await exec("mise", ["install", ...specs], miseOpts);
      if (install.exitCode !== 0) {
        finish("failed", failureReason(install, MISE_TIMEOUT_MS));
        continue;
      }
      // 第一个版本是默认版本：写进 mise 全局配置
      const use = await exec("mise", ["use", "--global", specs[0]!], miseOpts);
      if (use.exitCode === 0) finish("done");
      else finish("failed", `已安装，但设为默认版本失败：${failureReason(use, MISE_TIMEOUT_MS)}`);
      continue;
    }

    const tool = plan.tools.find((t) => t.name === step.name)!;
    const res = await exec("mise", ["use", "--global", `${tool.name}@${tool.wanted}`], miseOpts);
    if (res.exitCode === 0) finish("done");
    else finish("failed", failureReason(res, MISE_TIMEOUT_MS));
  }

  const alreadyInstalled =
    plan.packages.filter((p) => p.status === "installed").length +
    plan.runtimes.filter((r) => r.status === "installed").length +
    plan.tools.filter((t) => t.status === "installed").length;

  return {
    ok: results.every((r) => r.status === "done"),
    results,
    alreadyInstalled,
    unsupported: plan.packages.filter((p) => p.status === "unsupported").map((p) => p.id),
    miseConfigBackup: miseConfigBackup || undefined,
  };
}

/** 安装完成页 */
export function formatInstallSummary(
  result: InstallResult,
  plan: ApplyPlan,
  options: { manifestRef?: string; newTerminalHint?: boolean; /** 装完后检查出的问题，放在「打开新终端」之前 */ notice?: string } = {},
): string {
  const ref = options.manifestRef ?? "<清单>";
  const lines: string[] = [];
  const done = result.results.filter((r) => r.status === "done");
  const failed = result.results.filter((r) => r.status === "failed");

  const extras: string[] = [];
  if (result.alreadyInstalled > 0) extras.push(`${result.alreadyInstalled} 项本来就装好了`);
  if (result.unsupported.length > 0) extras.push(`${result.unsupported.length} 项不适用于 ${platformLabel(plan.platform)}`);
  const extraText = extras.length > 0 ? `（另有 ${extras.join("，")}）` : "";

  if (result.results.length === 0) {
    lines.push(`✓ 不需要安装任何东西${extraText}。`);
  } else if (failed.length === 0) {
    lines.push(`✓ 完成：${done.length} 项全部装好${extraText}`);
  } else {
    lines.push(`完成：${done.length} 项成功，${failed.length} 项失败${extraText}`);
    lines.push("");
    for (const f of failed) lines.push(`  ✗ ${f.step.name}：${f.error ?? "失败"}`);
    lines.push("");
    lines.push(`  → 处理好后重新运行 kp apply ${ref} 即可，已经装好的会自动跳过。`);
  }

  if (result.miseConfigBackup) {
    lines.push("");
    lines.push(`已备份运行环境的全局配置（想恢复时把它复制回去即可）：`);
    lines.push(`  ${result.miseConfigBackup}`);
  }

  if (options.notice) lines.push("", options.notice);

  if (done.length > 0 && options.newTerminalHint !== false) {
    lines.push("");
    lines.push("⚠ 请打开一个新的终端窗口，新装的命令才能使用。");
    lines.push(`  然后运行 kp check ${ref} 确认环境和清单一致。`);
  }

  lines.unshift(`清单：${plan.sources.map(shortSource).join(" → ")}`);
  return lines.join("\n");
}
