// M1 第 7 项：按安装计划真正安装（kp apply 不加 --dry-run）。
// - 先装开发工具（运行环境、命令行工具），再装软件：软件较慢，开发工具先装好就能先用
// - 软件：winget / brew 按顺序逐个安装（Windows Installer 同一时间只允许一个 MSI 安装）
// - 运行环境：mise install 装齐清单里的所有版本，再用 mise use -g 把第一个设为全局默认
// - 命令行工具：mise use -g 安装并设为全局默认
// - 一项失败不影响其他项；重新运行时会重新扫描，已经装好的自动跳过（中断后接着装）
// - Windows 上装前面几项时就开始下载后面的软件（prefetch.ts）
// 暂未做：Windows 只授权一次。
import type { ApplyPlan } from "./apply.ts";
import { appName, findApp } from "./apps.ts";
import { backupStamp, failureReason, joinFor, platformLabel, shortSource, wingetFailure, wingetInstall, wingetInstallOk } from "./common.ts";
import { proxyEnvFor } from "./network.ts";
import { startPrefetch } from "./prefetch.ts";
import { createProgressParser, InstallProgress, type ProgressSink } from "./progress.ts";
import type { MachineState } from "./scan.ts";
import type { InstalledRecord } from "./state.ts";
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
  error?: string;
  /** 这次真正装上的（不是本来就有的），记下来供 kp reset 使用 */
  fresh?: boolean;
  /** 这一项用了多少毫秒，其中开始安装前等下载用了多少 */
  totalMs?: number;
  waitMs?: number;
  /** 用的是提前下载好的文件；没有提前下载这一步时不写 */
  prefetched?: boolean;
  /** 选了其他盘，但这个软件没有装过去 */
  defaultLocation?: boolean;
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
  /** 和前面的准备工作共用一个进度，编号和百分比才是连续的；不传时不显示 */
  progress?: ProgressSink;
  /** 备份目录，默认 ~/.kitport/backups */
  backupDir?: string;
  now?: Date;
  /** 前面准备依赖时 mise 没装成功：运行环境和工具直接记为失败，原因用这句话 */
  miseUnavailable?: string;
  /** 软件装到这个文件夹下，每个软件一个子文件夹，如 D:\Apps；没有选其他盘时不传。只对 winget 有效 */
  appsRoot?: string;
  /** 每一项结束后调用（包括失败的），等它完成才开始下一项 */
  onStepDone?: (result: InstallStepResult) => Promise<void>;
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

/** 从计划里列出要做的安装步骤（顺序：运行环境 → 命令行工具 → 软件） */
export function listInstallSteps(plan: ApplyPlan): InstallStep[] {
  const steps: InstallStep[] = [];
  for (const r of plan.runtimes) {
    if (r.status !== "installed") steps.push({ kind: "runtime", name: r.name, detail: r.wanted.join(", ") });
  }
  for (const t of plan.tools) {
    if (t.status !== "installed") steps.push({ kind: "tool", name: t.name, detail: t.wanted });
  }
  for (const p of plan.packages) {
    if (p.status === "install" && p.installer) {
      steps.push({ kind: "package", name: p.id, detail: `${p.installer.kind}: ${p.installer.name}` });
    }
  }
  return steps;
}

/** 进度里显示的名称 */
export function stepLabel(step: InstallStep): string {
  return step.kind === "package" ? step.name : `${step.name} ${step.detail}`;
}

/** 备份 mise 全局配置，返回备份路径；原来没有全局配置时不需要备份 */
export async function backupMiseConfig(sys: Sys, backupDir: string, stamp: string): Promise<string | undefined> {
  const configPath = miseGlobalConfigPath(sys);
  if (!(await sys.exists(configPath))) return undefined;
  const target = joinFor(sys.platform, backupDir, `mise-config-${stamp}.toml`);
  await sys.writeFile(target, await sys.readFile(configPath));
  return target;
}

/** 文件夹存在且不是空的；存在但读不了时返回 unreadable */
const hasFiles = (sys: Sys, dir: string, unreadable: boolean): Promise<boolean> =>
  sys.readDir(dir).then((files) => files.length > 0, async () => unreadable && (await sys.exists(dir)));

/** 按计划安装（会改动电脑：调用前必须已经让用户确认过） */
export async function executeInstallPlan(
  plan: ApplyPlan,
  sys: Sys,
  options: ExecuteInstallOptions = {},
): Promise<InstallResult> {
  const steps = listInstallSteps(plan);
  const results: InstallStepResult[] = [];
  const proxyEnv = proxyEnvFor(options.proxyUrl);
  const progress = options.progress ?? new InstallProgress(steps.length);
  const stamp = backupStamp(options.now);
  const backupDir = options.backupDir ?? joinFor(sys.platform, sys.homeDir, ".kitport", "backups");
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

  const backupConfigOnce = async () => {
    miseConfigBackup ??= (await backupMiseConfig(sys, backupDir, stamp)) ?? "";
  };

  // 只有一项要装时没有可以重叠的时间，直接安装
  const downloadIds =
    plan.platform === "windows" && steps.length > 1
      ? plan.packages.flatMap((p) => (p.status === "install" && p.installer?.kind === "winget" ? [p.installer.name] : []))
      : [];
  const prefetch = downloadIds.length > 0 && (await has("winget")) ? startPrefetch(sys, downloadIds, PACKAGE_TIMEOUT_MS) : undefined;

  const wingetId = (step: InstallStep) => (step.kind === "package" ? plan.packages.find((p) => p.id === step.name)?.installer?.name : undefined);

  const beginStep = (step: InstallStep) => {
    const onWindows = step.kind === "package" && plan.platform === "windows";
    progress.begin(stepLabel(step), onWindows ? "如果弹出管理员授权窗口，请选「是」" : undefined);
  };

  /** waitMs：开始安装前等下载用了多久；没有提前下载时为 undefined */
  const runStep = async (step: InstallStep, startedAt: number, waitMs?: number): Promise<void> => {
    const id = wingetId(step);
    const downloaded = id === undefined ? undefined : prefetch?.file(id);
    if (downloaded) progress.update(1);
    const parse = createProgressParser(step.kind === "runtime" ? step.detail.split(", ").length : 1);
    const onOutput = (chunk: string) => progress.update(downloaded ? 1 : parse(chunk));
    const finish = (status: "done" | "failed", error?: string, fresh = status === "done", defaultLocation?: boolean) => {
      results.push({ step, status, error, fresh, totalMs: Date.now() - startedAt, waitMs, prefetched: waitMs === undefined ? undefined : downloaded !== undefined, ...(defaultLocation && { defaultLocation }) });
      progress.end(status === "done" ? undefined : (error ?? "失败"));
    };

    if (step.kind === "package") {
      const pkg = plan.packages.find((p) => p.id === step.name)!;
      const installer = pkg.installer!;
      const command = installer.kind === "winget" ? "winget" : "brew";
      if (!(await has(command))) {
        finish("failed", `找不到 ${command}`);
        return;
      }
      // winget 不读 HTTPS_PROXY（用系统代理），传 proxyEnv 只对 brew 有效
      const execOptions = { env: proxyEnv, timeoutMs: PACKAGE_TIMEOUT_MS, onOutput };
      // 每个软件单独一个文件夹：有些卸载程序会删掉整个目录
      const target = options.appsRoot && plan.platform === "windows" && installer.kind === "winget" ? joinFor("windows", options.appsRoot, pkg.id) : undefined;
      // 里面已经有东西（或看不了）时可能是用户自己的，不往里装
      const location = target && !(await hasFiles(sys, target, true)) ? target : undefined;
      const res =
        installer.kind === "winget"
          ? await wingetInstall(sys, installer.name, { ...execOptions, location })
          : await sys.exec("brew", installer.kind === "cask" ? ["install", "--cask", installer.name] : ["install", installer.name], execOptions);
      const ok = installer.kind === "winget" ? wingetInstallOk(res) : res.exitCode === 0;
      // winget 用过会自己删；没用上的（如已经有别的版本）这里删。失败时留着，重新运行不用再下载
      if (ok && downloaded) await sys.removeFile(downloaded).catch(() => {});
      if (ok) {
        const fresh = res.exitCode === 0;
        // 软件不支持换位置时 winget 多半不报错，只能看文件夹里有没有东西
        const defaultLocation = target !== undefined && fresh && !(location && (await hasFiles(sys, location, false)));
        finish("done", undefined, fresh, defaultLocation);
      } else finish("failed", installer.kind === "winget" ? wingetFailure(res, PACKAGE_TIMEOUT_MS) : failureReason(res, PACKAGE_TIMEOUT_MS));
      return;
    }

    // 运行环境、命令行工具都交给 mise
    if (options.miseUnavailable) {
      finish("failed", options.miseUnavailable);
      return;
    }
    if (!(await has("mise"))) {
      finish("failed", "找不到 mise（如果刚装好，请打开新终端后重新运行）");
      return;
    }
    try {
      await backupConfigOnce();
    } catch (e) {
      finish("failed", `备份运行环境的全局配置失败，没有改动：${e instanceof Error ? e.message : String(e)}`);
      return;
    }

    if (step.kind === "runtime") {
      const rt = plan.runtimes.find((r) => r.name === step.name)!;
      const specs = rt.wanted.map((v) => `${rt.name}@${v}`);
      const install = await sys.exec("mise", ["install", ...specs], { ...miseOpts, onOutput });
      if (install.exitCode !== 0) {
        finish("failed", failureReason(install, MISE_TIMEOUT_MS));
        return;
      }
      // 第一个版本是默认版本：写进 mise 全局配置
      const use = await sys.exec("mise", ["use", "--global", specs[0]!], miseOpts);
      if (use.exitCode === 0) finish("done");
      else finish("failed", `已安装，但设为默认版本失败：${failureReason(use, MISE_TIMEOUT_MS)}`);
      return;
    }

    const tool = plan.tools.find((t) => t.name === step.name)!;
    const res = await sys.exec("mise", ["use", "--global", `${tool.name}@${tool.wanted}`], { ...miseOpts, onOutput });
    if (res.exitCode === 0) finish("done");
    else finish("failed", failureReason(res, MISE_TIMEOUT_MS));
  };

  const pending = [...steps];
  while (pending.length > 0) {
    const startedAt = Date.now();
    let step = pending[0]!;
    let waitMs: number | undefined;
    // 运行环境和工具排在最前面，按顺序装；软件先装已经下载好的
    if (prefetch && step.kind === "package") {
      const ids = pending.map((s) => wingetId(s)!);
      const pick = () => {
        const id = prefetch.next(ids);
        return pending.find((s) => wingetId(s) === id)!;
      };
      step = pick();
      beginStep(step);
      const shown = wingetId(step)!;
      if (prefetch.downloading(shown)) {
        await prefetch.waitAny(ids, shown, (fraction) => progress.update(fraction));
        const ready = pick();
        if (ready !== step) {
          progress.putBack();
          step = ready;
          beginStep(step);
        }
      }
      waitMs = Date.now() - startedAt;
    } else beginStep(step);
    pending.splice(pending.indexOf(step), 1);
    await runStep(step, startedAt, waitMs);
    // 装好一项就告诉调用方：中途按 Ctrl+C 时，前面的已经记录下来
    await options.onStepDone?.(results.at(-1)!);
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

/** 这次真正装上的内容，记下来供 kp reset 使用；只切换默认版本的不算 */
export function installedRecords(plan: ApplyPlan, result: Pick<InstallResult, "results">): InstalledRecord[] {
  return result.results.flatMap(({ step, status, fresh }): InstalledRecord[] => {
    if (status !== "done" || !fresh) return [];
    if (step.kind === "runtime") {
      const item = plan.runtimes.find((r) => r.name === step.name)!;
      return item.missing.map((version) => ({ kind: "runtime", name: item.name, version }));
    }
    if (step.kind === "tool") {
      const item = plan.tools.find((t) => t.name === step.name)!;
      return item.defaultFix ? [] : [{ kind: "tool", name: item.name, version: item.wanted }];
    }
    return [{ kind: "package", name: plan.packages.find((p) => p.id === step.name)!.installer!.name }];
  });
}

/** 把这次装好的软件加进扫描结果；不重新扫描，winget export 要好几秒 */
export function withInstalledPackages(state: MachineState, plan: ApplyPlan, result: InstallResult): MachineState {
  const next = { ...state, wingetIds: new Set(state.wingetIds), brewFormulas: new Set(state.brewFormulas), brewCasks: new Set(state.brewCasks) };
  const lists = { winget: next.wingetIds, brew: next.brewFormulas, cask: next.brewCasks };
  for (const { step, status } of result.results) {
    if (step.kind !== "package" || status !== "done") continue;
    const installer = plan.packages.find((p) => p.id === step.name)!.installer!;
    lists[installer.kind].add(installer.name.toLowerCase());
  }
  return next;
}

export interface SummaryOptions {
  /** 实际运行过、确认能用的项目；只在这次没有安装内容（只改了 PATH）时列出 */
  usable?: string[];
  /** 有的项目没有生效时，这次装的里面真正能用的；全部能用时不传 */
  working?: string[];
  /** 装完后检查出的问题 */
  notice?: string;
  /** 全部确认过，不需要再让用户运行 kp check */
  confirmed?: boolean;
  /** 这次改动前的备份所在的文件夹；没有备份时不写 */
  backupDir?: string;
  /** 有失败时让用户重新运行哪个命令，默认 kp apply */
  retryCommand?: string;
}

/** 只装了 Obsidian 这样的图形软件时，不用提终端；不认识的软件可能有命令，照样提 */
const needsNewTerminal = (results: InstallStepResult[]) =>
  results.length === 0 ||
  results.some(({ step, status }) => {
    if (status !== "done") return false;
    const [kind, id] = step.detail.split(": ");
    const category = step.kind === "package" ? findApp(kind as "winget" | "brew" | "cask", id ?? "")?.category : undefined;
    return category === undefined || category === "dev";
  });

const nameOf = ({ step }: InstallStepResult) => (step.kind === "package" ? appName(step.name) : step.name);

/** 安装完成页：结论 → 要用户留意的 → 下一步。装了什么在前面的清单和进度里已经有，不重复 */
export function formatInstallSummary(result: Pick<InstallResult, "results">, options: SummaryOptions = {}): string {
  const usable = result.results.length === 0 && options.usable?.length ? `可以使用：${options.usable.join("、")}` : undefined;
  const failed = result.results.filter((r) => r.status === "failed");
  const blocks: string[] = [];
  if (failed.length === 0) {
    blocks.push(result.results.length > 0 ? "✓ 安装完成" : `✓ 完成${usable ? `，${usable}` : ""}`);
  } else {
    blocks.push(
      [
        `✗ ${failed.length} 项没装好${failed.length < result.results.length ? `，其余 ${result.results.length - failed.length} 项成功` : ""}`,
        "",
        ...failed.map((f) => `• ${nameOf(f)}：${f.error ?? "失败"}`),
        "",
        `处理好后重新运行 ${options.retryCommand ?? "kp apply"}，已经装好的会自动跳过。`,
      ].join("\n"),
    );
  }
  const elsewhere = result.results.filter((r) => r.status === "done" && r.defaultLocation).map(nameOf);
  if (elsewhere.length > 0) blocks.push(`这些软件没能换盘，装在默认位置：${elsewhere.join("、")}`);
  if (options.notice) blocks.push(options.notice);

  const next: string[] = [];
  if (failed.length < result.results.length || result.results.length === 0) {
    const { working } = options;
    // 有的没有生效时只写真正能用的，不笼统地说「就能用」
    const commands = working === undefined ? (result.results.length > 0 ? "新装的命令" : "这些命令") : working.join("、");
    if (commands !== "" && needsNewTerminal(result.results)) {
      const unsure = !options.confirmed && result.results.some((r) => r.step.kind !== "package");
      next.push(`请重新打开终端，再使用${working === undefined ? "" : " "}${commands}。${unsure ? "运行 kp check 可以确认是否正常。" : ""}`);
    }
  }
  if (next.length > 0) blocks.push(next.splice(0).join("\n"));
  if (options.backupDir) next.push(`改动前的 PATH 备份在 ${options.backupDir}`);
  if (next.length > 0) blocks.push(next.join("\n"));
  return blocks.join("\n\n");
}
