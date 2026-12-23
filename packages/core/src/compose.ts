// 把扫描后选好的软件和版本整理成清单内容，并补上另一个系统的安装方式。
import { versionMatches } from "./apply.ts";
import { findApp, packageKeyFor, type AppCategory } from "./apps.ts";
import { actualVersionMatches } from "./check.ts";
import type { ManifestContent } from "./manifest-writer.ts";
import type { PackageSpec, ResolvedManifest } from "./manifest.ts";
import type { ScannedApp } from "./scan-apps.ts";
import type { RuntimeScan, ScannedRuntime, ScannedTool } from "./scan-runtimes.ts";

/** 给用户看的名称和分类；分类数据里没有的算「其他软件」 */
export function describeApp(app: ScannedApp): { name: string; category: AppCategory } {
  const known = findApp(app.source, app.id);
  return { name: known?.name ?? app.name ?? app.id, category: known?.category ?? "other" };
}

export function composeManifest(apps: ScannedApp[], runtimes: ScannedRuntime[], tools: ScannedTool[]): ManifestContent {
  const packages: Record<string, PackageSpec> = {};
  for (const app of apps) {
    const known = findApp(app.source, app.id);
    // 本机的 ID 原样写：数据里的可能是另一个版本（如 Visual Studio 2022 / 2026）
    const spec: PackageSpec = {};
    if (app.source === "winget" || app.source === "msstore") {
      spec.winget = app.id;
      if (known?.brew) spec.brew = known.brew;
      else if (known?.cask) spec.cask = known.cask;
    } else {
      spec[app.source] = app.id;
      if (known?.winget) spec.winget = known.winget;
    }
    const base = packageKeyFor(app.source, app.id, app.name);
    let key = base;
    for (let n = 2; key in packages; n++) key = `${base}-${n}`;
    packages[key] = spec;
  }
  return {
    packages,
    runtimes: Object.fromEntries(runtimes.map((r) => [r.name, [r.version]])),
    tools: Object.fromEntries(tools.map((t) => [t.name, t.version])),
  };
}

/**
 * 本机在用自己装的（nvm、安装包等），而且不是清单要的版本：返回在用的是哪个，接在「本机在用」后面，如「 nvm 的 20.11.0」。
 * 清单要的版本由 withoutCurrent 处理
 */
export function foreignInUse(env: RuntimeScan, name: string, wanted: string[]): string | undefined {
  const current = env.runtimes.find((r) => r.name === name);
  if (!current || current.origin === "mise") return undefined;
  const version = current.actual ?? current.version;
  if (wanted.some((w) => [current.version, version].some((v) => actualVersionMatches(w, v)))) return undefined;
  return `${current.origin ? ` ${current.origin} 的` : "自己装的"} ${version}`;
}

/**
 * 去掉本机已经在用的版本（不管是 nvm 还是单独安装的）：kp sync 不重装，也不接管现有的安装。
 * 清单要几个版本并存、本机在用其中一个时：由 kitport 管理的，其余的装齐，默认版本不变；用户自己装的不接管，写进 skipped。
 */
export function withoutCurrent(manifest: ResolvedManifest, env: RuntimeScan): ResolvedManifest & { skipped: string[] } {
  const inUse = (list: { name: string; version: string; actual?: string }[], name: string, wanted: string) =>
    list.some((e) => e.name === name && [e.version, e.actual].some((v) => v !== undefined && versionMatches(wanted, { version: v, installed: true, active: true })));
  const keep = <T>(record: Record<string, T>, current: (name: string, entry: T) => boolean) =>
    Object.fromEntries(Object.entries(record).filter(([name, entry]) => !current(name, entry)));
  const skipped: string[] = [];
  const runtimes: ResolvedManifest["runtimes"] = {};
  for (const [name, entry] of Object.entries(manifest.runtimes)) {
    const current = entry.versions.find((v) => inUse(env.runtimes, name, v));
    const others = entry.versions.filter((v) => v !== current);
    if (current === undefined) runtimes[name] = entry;
    else if (others.length > 0 && env.runtimes.find((r) => r.name === name)!.origin === "mise") runtimes[name] = { ...entry, versions: [current, ...others] };
    else skipped.push(...others.map((v) => `${name} ${v}`));
  }
  return {
    ...manifest,
    skipped,
    runtimes,
    tools: keep(manifest.tools, (name, e) => inUse(env.tools, name, e.version)),
  };
}
