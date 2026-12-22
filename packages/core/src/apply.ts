// 对比清单与本机状态，生成安装计划（纯逻辑，不改动电脑）。
import { lookupMiseEntries, platformLabel, shortSource } from "./common.ts";
import type { ResolvedManifest } from "./manifest.ts";
import type { InstalledMiseEntry, MachineState } from "./scan.ts";
import type { Platform } from "./sys.ts";

export type PackagePlanStatus = "install" | "installed" | "unsupported";
export type VersionPlanStatus = "install" | "installed" | "mismatch";

export interface PackagePlanItem {
  id: string;
  installer?: { kind: "winget" | "brew" | "cask"; name: string };
  status: PackagePlanStatus;
  from: string;
}

export interface RuntimePlanItem {
  name: string;
  wanted: string[];
  installed: string[];
  missing: string[];
  status: VersionPlanStatus;
  /** 清单版本都装了，但没有设为全局默认：switch = 另一个版本在生效；set = 一个都没生效 */
  defaultFix?: DefaultFix;
  from: string;
}

export interface ToolPlanItem {
  name: string;
  wanted: string;
  installed: string[];
  status: VersionPlanStatus;
  defaultFix?: DefaultFix;
  from: string;
}

export type DefaultFix = "switch" | "set";

/** 默认版本是否已在全局生效；没生效时说明是「切换」还是「设为」默认 */
export function defaultFixFor(entries: InstalledMiseEntry[], wanted: string): DefaultFix | undefined {
  if (entries.some((e) => e.active && versionMatches(wanted, e))) return undefined;
  return entries.some((e) => e.active) ? "switch" : "set";
}

function defaultFixText(fix: DefaultFix): string {
  return fix === "switch" ? "需切换默认版本" : "需设为默认版本";
}

export interface ApplyPlan {
  platform: Platform;
  sources: string[];
  /** 清单包含运行环境或命令行工具，但本机未安装 mise */
  needMise: boolean;
  /** Windows 上清单有软件要装，但本机未检测到 winget */
  needWinget: boolean;
  /** macOS 上清单有软件要装，但本机未检测到 Homebrew */
  needBrew: boolean;
  packages: PackagePlanItem[];
  runtimes: RuntimePlanItem[];
  tools: ToolPlanItem[];
  /** 扫描本机时出的错；不为空时计划可能不准确 */
  warnings: string[];
}

/**
 * 按 mise 规则判断某个已安装条目是否满足清单要求的版本：
 * - `"3.12"` 匹配 `"3.12.7"`，不匹配 `"3.120.0"` 或 `"3.1.0"`
 * - `"zulu-21"` 匹配 `"zulu-21.0.13.1"`
 * - `"2"` 匹配 `"2.162.7"`
 * - `"temurin-21.0.5"` 匹配 `"temurin-21.0.5+11.0.LTS"`（+ 后面是构建号）
 * - `"latest"` 匹配任意已安装版本
 */
export function versionMatches(wanted: string, entry: InstalledMiseEntry): boolean {
  if (!entry.installed) return false;
  if (wanted === "latest") return true;
  if (entry.requestedVersion === wanted) return true;
  if (entry.version === wanted) return true;
  return [".", "-", "+"].some((sep) => entry.version.startsWith(wanted + sep));
}

/** 对比合并后的清单与本机扫描状态，生成安装计划 */
export function planApply(manifest: ResolvedManifest, state: MachineState): ApplyPlan {
  const packages: PackagePlanItem[] = [];
  for (const [id, spec] of Object.entries(manifest.packages)) {
    if (state.platform === "windows") {
      if (!spec.winget) {
        packages.push({ id, status: "unsupported", from: spec.from });
      } else {
        const installed = state.wingetIds.has(spec.winget.toLowerCase());
        packages.push({
          id,
          installer: { kind: "winget", name: spec.winget },
          status: installed ? "installed" : "install",
          from: spec.from,
        });
      }
    } else if (state.platform === "macos") {
      if (spec.brew) {
        const installed = state.brewFormulas.has(spec.brew.toLowerCase());
        packages.push({
          id,
          installer: { kind: "brew", name: spec.brew },
          status: installed ? "installed" : "install",
          from: spec.from,
        });
      } else if (spec.cask) {
        const installed = state.brewCasks.has(spec.cask.toLowerCase());
        packages.push({
          id,
          installer: { kind: "cask", name: spec.cask },
          status: installed ? "installed" : "install",
          from: spec.from,
        });
      } else {
        packages.push({ id, status: "unsupported", from: spec.from });
      }
    } else {
      packages.push({ id, status: "unsupported", from: spec.from });
    }
  }

  const runtimes: RuntimePlanItem[] = [];
  for (const [name, entry] of Object.entries(manifest.runtimes)) {
    const installedEntries = state.miseInstalled
      ? lookupMiseEntries(state.miseTools, name).filter((e) => e.installed)
      : [];
    const installedVersions = installedEntries.map((e) => e.version);
    const missing = entry.versions.filter((w) => !installedEntries.some((e) => versionMatches(w, e)));
    const defaultFix = missing.length === 0 ? defaultFixFor(installedEntries, entry.versions[0]!) : undefined;

    let status: VersionPlanStatus;
    if (missing.length === 0 && !defaultFix) {
      status = "installed";
    } else if (installedVersions.length > 0) {
      status = "mismatch";
    } else {
      status = "install";
    }

    runtimes.push({
      name,
      wanted: entry.versions,
      installed: installedVersions,
      missing,
      status,
      defaultFix,
      from: entry.from,
    });
  }

  const tools: ToolPlanItem[] = [];
  for (const [name, entry] of Object.entries(manifest.tools)) {
    const installedEntries = state.miseInstalled
      ? lookupMiseEntries(state.miseTools, name).filter((e) => e.installed)
      : [];
    const installedVersions = installedEntries.map((e) => e.version);
    const matched = installedEntries.some((e) => versionMatches(entry.version, e));
    const toolDefaultFix = matched ? defaultFixFor(installedEntries, entry.version) : undefined;

    let status: VersionPlanStatus;
    if (matched && !toolDefaultFix) {
      status = "installed";
    } else if (installedVersions.length > 0) {
      status = "mismatch";
    } else {
      status = "install";
    }

    tools.push({
      name,
      wanted: entry.version,
      installed: installedVersions,
      status,
      defaultFix: toolDefaultFix,
      from: entry.from,
    });
  }

  const hasManagedVersions = runtimes.length > 0 || tools.length > 0;
  const hasPackagesToInstall = packages.some((p) => p.status === "install");

  return {
    platform: state.platform,
    sources: manifest.sources,
    needMise: hasManagedVersions && !state.miseInstalled,
    needWinget: state.platform === "windows" && hasPackagesToInstall && !state.wingetAvailable,
    needBrew: state.platform === "macos" && hasPackagesToInstall && !state.brewAvailable,
    packages,
    runtimes,
    tools,
    warnings: state.warnings ?? [],
  };
}

/** 把安装计划整理成面向用户的中文输出 */
export function formatApplyPlan(
  plan: ApplyPlan,
  /** hidePrep：依赖准备另外展示时（kp apply 真正安装），不重复列其中的 Homebrew、mise；winget 要用户自己装，始终提示 */
  options: { dryRun?: boolean; hidePrep?: boolean } = {},
): string {
  const lines: string[] = [];
  const dryRun = options.dryRun === true;
  // 只有一份清单时来源都一样，不重复写
  const srcOf = (from: string) => (plan.sources.length > 1 ? ` （来自 ${shortSource(from)}）` : "");

  lines.push(dryRun ? "安装计划（预览模式 --dry-run，不会改动本机）" : "安装计划");
  lines.push(`  系统：${platformLabel(plan.platform)}`);
  lines.push(`  清单：${plan.sources.map(shortSource).join(" → ")}`);

  if (plan.warnings.length > 0) {
    lines.push("");
    for (const w of plan.warnings) lines.push(`⚠ ${w}`);
    lines.push("  以下结果可能不准确：已经装好的也可能显示为「要安装」。");
  }

  const prep: string[] = [];
  if (plan.needWinget) prep.push("本机未检测到 winget，请先从 Microsoft Store 安装「应用安装程序」");
  if (plan.needBrew && !options.hidePrep) prep.push("需要先安装 Homebrew（macOS 软件包管理器）");
  if (plan.needMise && !options.hidePrep) prep.push("需要先安装 mise（运行环境管理工具）");
  if (prep.length > 0) {
    lines.push("");
    lines.push("需要准备：");
    for (const item of prep) lines.push(`  · ${item}`);
  }

  if (plan.packages.length > 0) {
    lines.push("");
    lines.push("软件：");
    for (const pkg of plan.packages) {
      const src = srcOf(pkg.from);
      if (pkg.status === "installed") {
        lines.push(`  ✓ ${pkg.id}  已安装  [${pkg.installer!.kind}: ${pkg.installer!.name}]${src}`);
      } else if (pkg.status === "install") {
        lines.push(`  + ${pkg.id}  要安装  [${pkg.installer!.kind}: ${pkg.installer!.name}]${src}`);
      } else {
        lines.push(`  — ${pkg.id}  ${platformLabel(plan.platform)} 上不适用${src}`);
      }
    }
  }

  if (plan.runtimes.length > 0) {
    lines.push("");
    lines.push("运行环境：");
    for (const rt of plan.runtimes) {
      const src = srcOf(rt.from);
      const wantedStr = rt.wanted.join(", ");
      if (rt.status === "installed") {
        lines.push(`  ✓ ${rt.name} ${wantedStr}  已安装（本机：${rt.installed.join(", ")}）${src}`);
      } else if (rt.status === "mismatch" && rt.defaultFix) {
        lines.push(`  ↑ ${rt.name} ${wantedStr}  已安装，${defaultFixText(rt.defaultFix)}${src}`);
      } else if (rt.status === "mismatch") {
        lines.push(`  ↑ ${rt.name} ${wantedStr}  版本不同（本机：${rt.installed.join(", ")}，缺少：${rt.missing.join(", ")}）${src}`);
      } else {
        lines.push(`  + ${rt.name} ${wantedStr}  要安装${src}`);
      }
    }
  }

  if (plan.tools.length > 0) {
    lines.push("");
    lines.push("命令行工具：");
    for (const t of plan.tools) {
      const src = srcOf(t.from);
      if (t.status === "installed") {
        lines.push(`  ✓ ${t.name}@${t.wanted}  已安装（本机：${t.installed.join(", ")}）${src}`);
      } else if (t.status === "mismatch" && t.defaultFix) {
        lines.push(`  ↑ ${t.name}@${t.wanted}  已安装，${defaultFixText(t.defaultFix)}${src}`);
      } else if (t.status === "mismatch") {
        lines.push(`  ↑ ${t.name}@${t.wanted}  版本不同（本机：${t.installed.join(", ")}）${src}`);
      } else {
        lines.push(`  + ${t.name}@${t.wanted}  要安装${src}`);
      }
    }
  }

  const allStatuses = [
    ...plan.packages.map((p) => p.status),
    ...plan.runtimes.map((r) => r.status),
    ...plan.tools.map((t) => t.status),
  ];
  const installCount = allStatuses.filter((s) => s === "install").length;
  const defaultFixCount = [...plan.runtimes, ...plan.tools].filter((i) => i.status === "mismatch" && i.defaultFix).length;
  const mismatchCount = allStatuses.filter((s) => s === "mismatch").length - defaultFixCount;
  const installedCount = allStatuses.filter((s) => s === "installed").length;
  const unsupportedCount = allStatuses.filter((s) => s === "unsupported").length;

  const summaryParts: string[] = [];
  if (installCount > 0) summaryParts.push(`要安装 ${installCount} 项`);
  if (mismatchCount > 0) summaryParts.push(`版本不同 ${mismatchCount} 项`);
  if (defaultFixCount > 0) summaryParts.push(`需设为默认 ${defaultFixCount} 项`);
  if (installedCount > 0) summaryParts.push(`已安装 ${installedCount} 项`);
  if (unsupportedCount > 0) summaryParts.push(`当前系统不适用 ${unsupportedCount} 项`);

  lines.push("");
  if (summaryParts.length === 0) {
    lines.push("汇总：清单为空，无需操作。");
  } else {
    lines.push(`汇总：${summaryParts.join("，")}。`);
  }

  if (plan.packages.some((p) => p.status === "install" && p.installer?.kind === "winget")) {
    lines.push("提示：安装软件时，Windows 可能会多次弹出管理员授权窗口。拒绝时，那一项会记为失败，其他项照常安装。");
  }

  if (dryRun) {
    lines.push("本次为预览模式（--dry-run），未对本机做任何改动。");
  }

  return lines.join("\n");
}
