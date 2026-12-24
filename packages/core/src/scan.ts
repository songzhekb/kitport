// 扫描本机已安装的软件、运行环境和命令行工具（只读，不改动电脑）。
// 所有系统访问均通过 Sys 接口完成，方便测试与后续换 Go。
import { join } from "node:path";
import { sameAppIds } from "./apps.ts";
import { cached, cachedExec } from "./scan-cache.ts";
import { findInstalledStoreIds, listStorePackages, needsStoreLookup } from "./store.ts";
import type { Platform, Sys } from "./sys.ts";

export interface InstalledMiseEntry {
  version: string;
  requestedVersion?: string;
  installed: boolean;
  active: boolean;
}

export interface MachineState {
  platform: Platform;
  wingetAvailable: boolean;
  /** winget 已安装软件 ID（统一小写） */
  wingetIds: Set<string>;
  brewAvailable: boolean;
  /** Homebrew 已安装 formula 名称（统一小写） */
  brewFormulas: Set<string>;
  /** Homebrew 已安装 cask 名称（统一小写） */
  brewCasks: Set<string>;
  miseInstalled: boolean;
  /** mise 已安装的运行环境与工具，键为 mise 名称（如 node、java、npm:@salesforce/cli） */
  miseTools: Record<string, InstalledMiseEntry[]>;
  /** 扫描中出错、结果可能不准确的说明（为空表示扫描正常） */
  warnings: string[];
}

function isJson(text: string): boolean {
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}

/** 取命令出错信息的第一行，用于警告文字 */
function firstLine(res: { stderr: string; stdout: string; exitCode: number; timedOut?: boolean }): string {
  if (res.timedOut) return "超时";
  const line = (res.stderr.trim() || res.stdout.trim()).split(/\r?\n/)[0]?.trim();
  return line ? `退出码 ${res.exitCode}：${line.slice(0, 120)}` : `退出码 ${res.exitCode}`;
}

export interface WingetPackage {
  id: string;
  /** 软件源的名称：winget 或 msstore */
  source: string;
}

/** 解析 `winget export` 生成的 JSON，保留原来的大小写；同一个 ID 只留一条 */
export function parseWingetExport(jsonText: string): WingetPackage[] {
  const packages = new Map<string, WingetPackage>();
  let data: unknown;
  try {
    data = JSON.parse(jsonText);
  } catch {
    return [];
  }
  const sources = (data as { Sources?: unknown })?.Sources;
  if (!Array.isArray(sources)) return [];
  for (const src of sources) {
    const pkgs = (src as { Packages?: unknown })?.Packages;
    const sourceName = (src as { SourceDetails?: { Name?: unknown } })?.SourceDetails?.Name;
    if (!Array.isArray(pkgs)) continue;
    for (const pkg of pkgs) {
      const id = (pkg as { PackageIdentifier?: unknown })?.PackageIdentifier;
      if (typeof id !== "string" || id.trim() === "") continue;
      const key = id.trim().toLowerCase();
      if (!packages.has(key)) packages.set(key, { id: id.trim(), source: typeof sourceName === "string" ? sourceName : "winget" });
    }
  }
  return [...packages.values()];
}

function addNames(target: Set<string>, values: unknown[]): void {
  for (const v of values.flat()) {
    if (typeof v === "string" && v.trim() !== "") target.add(v.trim().toLowerCase());
  }
}

export interface BrewInstalled {
  /** 清单里可能写到的所有名称（含别名、旧名），用来判断装没装 */
  formulas: Set<string>;
  casks: Set<string>;
  /** 用户自己装的，每个软件一条；不含作为依赖装上的 */
  packages: { source: "brew" | "cask"; id: string }[];
}

/** 解析 `brew info --json=v2 --installed` 的 JSON 输出 */
export function parseBrewInstalled(jsonText: string): BrewInstalled {
  const packages: BrewInstalled["packages"] = [];
  const formulas = new Set<string>();
  const casks = new Set<string>();
  const trimmed = jsonText.trim();
  if (!trimmed) return { formulas, casks, packages };
  let data: unknown;
  try {
    data = JSON.parse(trimmed);
  } catch {
    return { formulas, casks, packages };
  }
  const rawFormulas = (data as { formulae?: unknown })?.formulae;
  if (Array.isArray(rawFormulas)) {
    for (const f of rawFormulas) {
      // 清单可以写别名（python3 → python@3.13）或改名前的旧名，brew install 都认
      const { name, full_name, aliases, oldnames, installed } = (f ?? {}) as Record<string, unknown>;
      const id = full_name ?? name;
      const requested = Array.isArray(installed) && installed.some((i) => i?.installed_on_request === true);
      if (typeof id === "string" && requested) packages.push({ source: "brew", id });
      addNames(formulas, [name, full_name, aliases, oldnames]);
    }
  }
  const rawCasks = (data as { casks?: unknown })?.casks;
  if (Array.isArray(rawCasks)) {
    for (const c of rawCasks) {
      // 第三方 tap 的 cask 在清单里写全名（user/tap/name），对应 full_token
      const { token, full_token, old_tokens } = (c ?? {}) as Record<string, unknown>;
      const id = full_token ?? token;
      if (typeof id === "string") packages.push({ source: "cask", id });
      addNames(casks, [token, full_token, old_tokens]);
    }
  }
  return { formulas, casks, packages };
}

/** 解析 `mise ls --json` 的输出 */
export function parseMiseList(jsonText: string): Record<string, InstalledMiseEntry[]> {
  const result: Record<string, InstalledMiseEntry[]> = {};
  const trimmed = jsonText.trim();
  if (!trimmed) return result;
  let data: unknown;
  try {
    data = JSON.parse(trimmed);
  } catch {
    return result;
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) return result;

  for (const [name, list] of Object.entries(data as Record<string, unknown>)) {
    if (!Array.isArray(list)) continue;
    const entries: InstalledMiseEntry[] = [];
    for (const item of list) {
      if (!item || typeof item !== "object") continue;
      const rec = item as Record<string, unknown>;
      if (typeof rec.version !== "string" || rec.version.trim() === "") continue;
      entries.push({
        version: rec.version.trim(),
        requestedVersion: typeof rec.requested_version === "string" ? rec.requested_version.trim() : undefined,
        installed: rec.installed !== false,
        active: rec.active === true,
      });
    }
    if (entries.length > 0) result[name] = entries;
  }
  return result;
}

interface WingetScan {
  available: boolean;
  packages: WingetPackage[];
  warning?: string;
}

export function scanWinget(sys: Sys): Promise<WingetScan> {
  return cached(sys, "winget-export", () => exportWinget(sys), (scan) => scan.available && scan.warning === undefined);
}

async function exportWinget(sys: Sys): Promise<WingetScan> {
  const tempFile = join(sys.tempDir, `kitport-winget-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.json`);
  try {
    const res = await sys.exec("winget", ["export", "-o", tempFile, "--accept-source-agreements"], {
      timeoutMs: 30000,
    });
    if (res.notFound) return { available: false, packages: [] };
    // 有软件无法导出时 winget 也可能返回非 0，所以以导出文件为准
    if (!(await sys.exists(tempFile))) {
      return { available: true, packages: [], warning: `无法读取已安装的软件（winget export 失败，${firstLine(res)}）` };
    }
    const text = await sys.readFile(tempFile);
    if (!isJson(text)) {
      return { available: true, packages: [], warning: "无法读取已安装的软件（winget export 的结果不是有效的 JSON）" };
    }
    const packages = parseWingetExport(text);
    // 软件源连不上时 winget 也会导出成功，只是列表是空的
    const warning = packages.length === 0 && res.exitCode !== 0 ? `已安装的软件可能没有读全（winget export，${firstLine(res)}）` : undefined;
    return { available: true, packages, warning };
  } finally {
    // 超时后文件可能还被占用：删不掉临时文件不影响扫描结果
    await sys.removeFile(tempFile).catch(() => {});
  }
}

export async function scanBrew(sys: Sys): Promise<BrewInstalled & { available: boolean; warning?: string }> {
  const nothing = { formulas: new Set<string>(), casks: new Set<string>(), packages: [] };
  const res = await cachedExec(sys, "brew", ["info", "--json=v2", "--installed"], { timeoutMs: 30000 });
  if (res.notFound) return { available: false, ...nothing };
  if (res.exitCode !== 0 || !isJson(res.stdout)) {
    const why = res.exitCode !== 0 ? firstLine(res) : "结果不是有效的 JSON";
    return { available: true, ...nothing, warning: `无法读取已安装的软件（brew info 失败，${why}）` };
  }
  const parsed = parseBrewInstalled(res.stdout);
  return { available: true, ...parsed };
}

async function scanMise(
  sys: Sys,
): Promise<{ installed: boolean; tools: Record<string, InstalledMiseEntry[]>; warning?: string }> {
  // 在主目录运行：active 表示「在当前目录生效的版本」，项目目录的 .mise.toml 会改变它；
  // kitport 管的是全局默认版本，所以固定在主目录看
  const res = await cachedExec(sys, "mise", ["ls", "--json"], { cwd: sys.homeDir, timeoutMs: 15000 });
  if (res.notFound) return { installed: false, tools: {} };
  if (res.exitCode !== 0 || !isJson(res.stdout)) {
    const why = res.exitCode !== 0 ? firstLine(res) : "结果不是有效的 JSON";
    return { installed: true, tools: {}, warning: `无法读取已安装的运行环境和工具（mise ls 失败，${why}）` };
  }
  return { installed: true, tools: parseMiseList(res.stdout) };
}

/** 安装后只重新读 mise 的记录，其余沿用之前的扫描结果（winget export 要好几秒） */
export async function rescanMise(sys: Sys, state: MachineState): Promise<MachineState> {
  const mise = await scanMise(sys);
  return { ...state, miseInstalled: mise.installed, miseTools: mise.tools };
}

/** 把清单里写的、本机已装的商店软件加进扫描结果；清单里没有商店软件时不联网。listing：已经在读的本机商店软件 */
export async function addStoreApps(sys: Sys, state: MachineState, ids: (string | undefined)[], listing?: ReturnType<typeof listStorePackages>): Promise<MachineState> {
  const missing = ids.filter((id): id is string => id !== undefined && !state.wingetIds.has(id.toLowerCase()));
  if (state.platform !== "windows") return state;
  // 本机可能装的是另一个来源的同一个软件；已经有了就不用查
  const others = missing.map(sameAppIds);
  const wanted = missing.filter((_, i) => !others[i]!.some((o) => state.wingetIds.has(o)));
  const { installed, warning } = await findInstalledStoreIds(sys, [...wanted, ...wanted.flatMap(sameAppIds)], wanted, listing);
  return {
    ...state,
    wingetIds: new Set([...state.wingetIds, ...installed]),
    warnings: warning ? [...state.warnings, warning] : state.warnings,
  };
}

/** 扫描本机，并认出清单里写的商店软件 */
export async function scanFor(sys: Sys, manifest: { packages: Record<string, { winget?: string }> }): Promise<MachineState> {
  const ids = Object.values(manifest.packages).map((p) => p.winget);
  // 读本机的商店软件要一两秒，不等 winget export 完；清单里写的是 winget ID，本机装的也可能是商店版
  const listing = sys.platform === "windows" && ids.some((id) => id !== undefined && [id, ...sameAppIds(id)].some(needsStoreLookup)) ? listStorePackages(sys) : undefined;
  // 扫描先出错时没有人等它
  listing?.catch(() => {});
  return addStoreApps(sys, await scanMachine(sys), ids, listing);
}

/** 并行扫描本机已安装的软件、运行环境和命令行工具；不认从微软商店装的软件，要认时用 scanFor */
export async function scanMachine(sys: Sys): Promise<MachineState> {
  const [pkgState, miseState] = await Promise.all([
    sys.platform === "windows"
      ? scanWinget(sys).then((w) => ({
          warning: w.warning,
          wingetAvailable: w.available,
          wingetIds: new Set(w.packages.map((p) => p.id.toLowerCase())),
          brewAvailable: false,
          brewFormulas: new Set<string>(),
          brewCasks: new Set<string>(),
        }))
      : sys.platform === "macos"
        ? scanBrew(sys).then((b) => ({
            warning: b.warning,
            wingetAvailable: false,
            wingetIds: new Set<string>(),
            brewAvailable: b.available,
            brewFormulas: b.formulas,
            brewCasks: b.casks,
          }))
        : Promise.resolve({
            warning: undefined as string | undefined,
            wingetAvailable: false,
            wingetIds: new Set<string>(),
            brewAvailable: false,
            brewFormulas: new Set<string>(),
            brewCasks: new Set<string>(),
          }),
    scanMise(sys),
  ]);

  const { warning: pkgWarning, ...pkgRest } = pkgState;
  return {
    platform: sys.platform,
    ...pkgRest,
    miseInstalled: miseState.installed,
    miseTools: miseState.tools,
    warnings: [pkgWarning, miseState.warning].filter((w): w is string => w !== undefined),
  };
}
