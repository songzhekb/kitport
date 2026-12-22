// 扫描本机已安装的软件、运行环境和命令行工具（只读，不改动电脑）。
// 所有系统访问均通过 Sys 接口完成，方便测试与后续换 Go。
import { join } from "node:path";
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

/** 解析 `winget export` 生成的 JSON，提取所有 PackageIdentifier（统一小写） */
export function parseWingetExport(jsonText: string): Set<string> {
  const ids = new Set<string>();
  const trimmed = jsonText.trim();
  if (!trimmed) return ids;
  let data: unknown;
  try {
    data = JSON.parse(trimmed);
  } catch {
    return ids;
  }
  const sources = (data as { Sources?: unknown })?.Sources;
  if (!Array.isArray(sources)) return ids;
  for (const src of sources) {
    const pkgs = (src as { Packages?: unknown })?.Packages;
    if (!Array.isArray(pkgs)) continue;
    for (const pkg of pkgs) {
      const id = (pkg as { PackageIdentifier?: unknown })?.PackageIdentifier;
      if (typeof id === "string" && id.trim() !== "") {
        ids.add(id.trim().toLowerCase());
      }
    }
  }
  return ids;
}

function addNames(target: Set<string>, values: unknown[]): void {
  for (const v of values.flat()) {
    if (typeof v === "string" && v.trim() !== "") target.add(v.trim().toLowerCase());
  }
}

/** 解析 `brew info --json=v2 --installed` 的 JSON 输出 */
export function parseBrewInstalled(jsonText: string): { formulas: Set<string>; casks: Set<string> } {
  const formulas = new Set<string>();
  const casks = new Set<string>();
  const trimmed = jsonText.trim();
  if (!trimmed) return { formulas, casks };
  let data: unknown;
  try {
    data = JSON.parse(trimmed);
  } catch {
    return { formulas, casks };
  }
  const rawFormulas = (data as { formulae?: unknown })?.formulae;
  if (Array.isArray(rawFormulas)) {
    for (const f of rawFormulas) {
      // 清单可以写别名（python3 → python@3.13）或改名前的旧名，brew install 都认
      const { name, full_name, aliases, oldnames } = (f ?? {}) as Record<string, unknown>;
      addNames(formulas, [name, full_name, aliases, oldnames]);
    }
  }
  const rawCasks = (data as { casks?: unknown })?.casks;
  if (Array.isArray(rawCasks)) {
    for (const c of rawCasks) {
      // 第三方 tap 的 cask 在清单里写全名（user/tap/name），对应 full_token
      const { token, full_token, old_tokens } = (c ?? {}) as Record<string, unknown>;
      addNames(casks, [token, full_token, old_tokens]);
    }
  }
  return { formulas, casks };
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

async function scanWinget(sys: Sys): Promise<{ available: boolean; ids: Set<string>; warning?: string }> {
  const tempFile = join(sys.tempDir, `kitport-winget-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.json`);
  try {
    const res = await sys.exec("winget", ["export", "-o", tempFile, "--accept-source-agreements"], {
      timeoutMs: 30000,
    });
    if (res.notFound) return { available: false, ids: new Set() };
    // 有软件无法导出时 winget 也可能返回非 0，所以以导出文件为准
    if (!(await sys.exists(tempFile))) {
      return { available: true, ids: new Set(), warning: `无法读取已安装的软件（winget export 失败，${firstLine(res)}）` };
    }
    const text = await sys.readFile(tempFile);
    if (!isJson(text)) {
      return { available: true, ids: new Set(), warning: "无法读取已安装的软件（winget export 的结果不是有效的 JSON）" };
    }
    return { available: true, ids: parseWingetExport(text) };
  } finally {
    // 超时后文件可能还被占用：删不掉临时文件不影响扫描结果
    await sys.removeFile(tempFile).catch(() => {});
  }
}

async function scanBrew(
  sys: Sys,
): Promise<{ available: boolean; formulas: Set<string>; casks: Set<string>; warning?: string }> {
  const res = await sys.exec("brew", ["info", "--json=v2", "--installed"], { timeoutMs: 30000 });
  if (res.notFound) return { available: false, formulas: new Set(), casks: new Set() };
  if (res.exitCode !== 0 || !isJson(res.stdout)) {
    const why = res.exitCode !== 0 ? firstLine(res) : "结果不是有效的 JSON";
    return { available: true, formulas: new Set(), casks: new Set(), warning: `无法读取已安装的软件（brew info 失败，${why}）` };
  }
  const parsed = parseBrewInstalled(res.stdout);
  return { available: true, ...parsed };
}

async function scanMise(
  sys: Sys,
): Promise<{ installed: boolean; tools: Record<string, InstalledMiseEntry[]>; warning?: string }> {
  // 在主目录运行：active 表示「在当前目录生效的版本」，项目目录的 .mise.toml 会改变它；
  // kitport 管的是全局默认版本，所以固定在主目录看
  const res = await sys.exec("mise", ["ls", "--json"], { cwd: sys.homeDir, timeoutMs: 15000 });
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

/** 并行扫描本机已安装的软件、运行环境和命令行工具 */
export async function scanMachine(sys: Sys): Promise<MachineState> {
  const [pkgState, miseState] = await Promise.all([
    sys.platform === "windows"
      ? scanWinget(sys).then((w) => ({
          warning: w.warning,
          wingetAvailable: w.available,
          wingetIds: w.ids,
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
