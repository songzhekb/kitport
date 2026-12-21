// kp check 核心逻辑：检查软件是否已安装，以及运行环境/命令行工具「实际执行到的版本」是否与清单一致。
// 固定在用户主目录（sys.homeDir）下运行版本命令，避免项目目录的 .mise.toml 干扰全局检查。
import { basename } from "node:path";
import { planApply, versionMatches, type PackagePlanItem } from "./apply.ts";
import type { ResolvedManifest } from "./manifest.ts";
import { isGitHubRef } from "./manifest-reader.ts";
import { scanMachine, type InstalledMiseEntry, type MachineState } from "./scan.ts";
import type { Platform, Sys } from "./sys.ts";

export type OriginKind = "mise" | "nvm" | "fnm" | "volta" | "pyenv" | "homebrew" | "windows-store" | "other";

export interface ExecutableOrigin {
  kind: OriginKind;
  label: string;
  path: string;
}

export interface CommandProbeSpec {
  command: string;
  args: string[];
  parseVersion: (output: string) => string | undefined;
  /** 同一个版本的其他写法（如 Zulu 自己的版本号），任一写法匹配清单即可 */
  altVersions?: (output: string) => string[];
  /** 运行版本命令的超时（毫秒），默认 10 秒 */
  timeoutMs?: number;
}

const RUNTIME_PROBE_TIMEOUT_MS = 10000;
/** sf 这类 Node 写的工具冷启动较慢 */
const TOOL_PROBE_TIMEOUT_MS = 15000;

/**
 * 不一致的类型，决定修复步骤怎么写：
 * - missing：没装（交给 kp apply）
 * - mismatch：装了但实际运行的版本不对
 * - missing-extra：默认版本对，缺少并存的其他版本
 * - not-found：kitport 已装好，但当前终端找不到命令
 * - timeout：版本命令超时
 */
export type CheckFailure = "missing" | "mismatch" | "missing-extra" | "not-found" | "timeout";

export interface RuntimeCheckItem {
  name: string;
  /** 显示用的名称（命令行工具显示命令名，如 sf） */
  displayName: string;
  failure?: CheckFailure;
  /** 清单要求的版本列表（第一个为默认版本） */
  wanted: string[];
  /** 是否能运行命令检测实际执行版本；false 表示不认识的运行环境，仅回退查 mise */
  probed: boolean;
  ok: boolean;
  actualVersion?: string;
  origin?: ExecutableOrigin;
  /** mise 中是否已安装清单要求的默认版本 */
  miseHasDefault: boolean;
  /** 多版本并存时，mise 中缺失的其余版本 */
  missingExtraVersions: string[];
  reason?: string;
  fixHint?: string;
  /** ok 为 true 但需要注意（如不是 mise 管理的）；不影响退出码 */
  warning?: string;
  from: string;
}

export interface ToolCheckItem {
  name: string;
  displayName: string;
  failure?: CheckFailure;
  wanted: string;
  probed: boolean;
  ok: boolean;
  actualVersion?: string;
  origin?: ExecutableOrigin;
  miseHasWanted: boolean;
  reason?: string;
  fixHint?: string;
  /** ok 为 true 但需要注意（如不是 mise 管理的）；不影响退出码 */
  warning?: string;
  from: string;
}

export interface CheckReport {
  ok: boolean;
  platform: Platform;
  sources: string[];
  miseInstalled: boolean;
  warnings: string[];
  packages: PackagePlanItem[];
  runtimes: RuntimeCheckItem[];
  tools: ToolCheckItem[];
}

/** 解析 `java -version` 输出（支持识别 Zulu / Temurin / Corretto / GraalVM / Microsoft 发行版） */
export function parseJavaVersion(output: string): string | undefined {
  const verMatch = output.match(/version\s+"([^"]+)"/i);
  if (!verMatch) return undefined;
  const ver = verMatch[1]!.trim();
  if (/zulu/i.test(output)) return `zulu-${ver}`;
  if (/temurin|adoptium/i.test(output)) return `temurin-${ver}`;
  if (/corretto/i.test(output)) return `corretto-${ver}`;
  if (/graalvm/i.test(output)) return `graalvm-${ver}`;
  if (/microsoft/i.test(output)) return `microsoft-${ver}`;
  return ver;
}

/**
 * Zulu 有两套版本号：`java -version` 显示 OpenJDK 版本（21.0.13.1），
 * mise 记录的是 Zulu 自己的版本（zulu-21.54.201.0），对应输出里的 `Zulu21.54+201`。
 */
export function parseZuluBuildVersion(output: string): string | undefined {
  const m = output.match(/Zulu(\d+)\.(\d+)\+(\d+)/i);
  return m ? `zulu-${m[1]}.${m[2]}.${m[3]}` : undefined;
}

const RUNTIME_PROBES: Record<string, CommandProbeSpec> = {
  node: {
    command: "node",
    args: ["-v"],
    parseVersion: (out) => out.match(/v?(\d+\.\d+\.\d+(?:[-+][^\s]+)?)/)?.[1],
  },
  java: {
    command: "java",
    args: ["-version"],
    parseVersion: parseJavaVersion,
    altVersions: (out) => {
      const zulu = parseZuluBuildVersion(out);
      return zulu ? [zulu] : [];
    },
  },
  python: {
    command: "python",
    args: ["--version"],
    parseVersion: (out) => out.match(/Python\s+(\d+\.\d+(?:\.\d+)?)/i)?.[1],
  },
  go: {
    command: "go",
    args: ["version"],
    parseVersion: (out) => out.match(/go(\d+\.\d+(?:\.\d+)?)/)?.[1],
  },
};

const TOOL_PROBES: Record<string, CommandProbeSpec> = {
  "npm:@salesforce/cli": {
    command: "sf",
    args: ["--version"],
    parseVersion: (out) => out.match(/@salesforce\/cli\/(\d+\.\d+\.\d+)/)?.[1] ?? out.match(/(\d+\.\d+\.\d+)/)?.[1],
  },
  "npm:pnpm": {
    command: "pnpm",
    args: ["--version"],
    parseVersion: (out) => out.match(/(\d+\.\d+\.\d+)/)?.[1],
  },
  "npm:yarn": {
    command: "yarn",
    args: ["--version"],
    parseVersion: (out) => out.match(/(\d+\.\d+\.\d+)/)?.[1],
  },
  "npm:typescript": {
    command: "tsc",
    args: ["--version"],
    parseVersion: (out) => out.match(/Version\s+(\d+\.\d+\.\d+)/i)?.[1],
  },
};

/** 根据可执行文件路径判断它来自哪个管理器 */
export function classifyExecutableOrigin(execPath: string): ExecutableOrigin {
  const normalized = execPath.trim().replace(/\\/g, "/").toLowerCase();
  if (/(^|\/)\.?mise\//.test(normalized) || normalized.includes("/mise/shims/")) {
    return { kind: "mise", label: "mise", path: execPath };
  }
  if (normalized.includes("/nvm4w/") || normalized.includes("/.nvm/") || normalized.includes("/nvm/")) {
    return { kind: "nvm", label: "nvm", path: execPath };
  }
  if (normalized.includes("/fnm/") || normalized.includes("/.fnm/")) {
    return { kind: "fnm", label: "fnm", path: execPath };
  }
  if (normalized.includes("/volta/") || normalized.includes("/.volta/")) {
    return { kind: "volta", label: "Volta", path: execPath };
  }
  if (normalized.includes("/pyenv/") || normalized.includes("/.pyenv/")) {
    return { kind: "pyenv", label: "pyenv", path: execPath };
  }
  if (normalized.includes("/homebrew/") || normalized.includes("/cellar/")) {
    return { kind: "homebrew", label: "Homebrew", path: execPath };
  }
  if (normalized.includes("/windowsapps/")) {
    return { kind: "windows-store", label: "Microsoft Store", path: execPath };
  }
  return { kind: "other", label: execPath, path: execPath };
}

/**
 * 判断实际执行到的版本是否满足清单要求：
 * - 支持与 mise 相同的前缀段匹配（`"3.12"` 匹配 `"3.12.10"`，`"zulu-21"` 匹配 `"zulu-21.0.13.0.3"`）
 * - 对不带发行版前缀的要求（如 `"21"`），也能匹配带发行版前缀的实际输出（`"zulu-21.0.13.0.3"`）
 */
export function actualVersionMatches(wanted: string, actual: string): boolean {
  if (wanted === "latest") return actual.trim() !== "";
  const w = wanted.toLowerCase();
  const a = actual.toLowerCase();
  if (a === w || a.startsWith(`${w}.`) || a.startsWith(`${w}-`)) return true;
  // 末尾的 .0 不影响版本（zulu-21.54.201.0 与 zulu-21.54.201 相同）
  const trimZeros = (v: string) => v.replace(/(\.0)+$/, "");
  if (trimZeros(a) === trimZeros(w)) return true;
  // 清单没指定发行版（纯数字开头，如 "21"），而实际输出带发行版前缀（如 "zulu-21.0.13"）
  if (/^\d/.test(w)) {
    const stripped = a.replace(/^[a-z]+-/, "");
    if (stripped === w || stripped.startsWith(`${w}.`) || stripped.startsWith(`${w}-`)) return true;
  }
  return false;
}

function lookupMise(tools: Record<string, InstalledMiseEntry[]>, name: string): InstalledMiseEntry[] {
  if (tools[name]) return tools[name]!;
  const lower = name.toLowerCase();
  for (const [k, v] of Object.entries(tools)) {
    if (k.toLowerCase() === lower) return v;
  }
  return [];
}

async function locateExecutable(sys: Sys, command: string): Promise<ExecutableOrigin | undefined> {
  const locator = sys.platform === "windows" ? "where" : "which";
  const res = await sys.exec(locator, [command], { cwd: sys.homeDir, timeoutMs: 5000 });
  if (res.exitCode !== 0) return undefined;
  const first = res.stdout
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find((l) => l !== "");
  if (!first) return undefined;
  return classifyExecutableOrigin(first);
}

interface ProbeResult {
  found: boolean;
  timedOut?: boolean;
  version?: string;
  /** version 以外、同一版本的其他写法 */
  altVersions: string[];
  origin?: ExecutableOrigin;
}

async function probeCommand(sys: Sys, spec: CommandProbeSpec, defaultTimeoutMs: number): Promise<ProbeResult> {
  const timeoutMs = spec.timeoutMs ?? defaultTimeoutMs;
  const [verRes, origin] = await Promise.all([
    sys.exec(spec.command, spec.args, { cwd: sys.homeDir, timeoutMs }),
    locateExecutable(sys, spec.command),
  ]);
  if (verRes.timedOut) return { found: true, timedOut: true, altVersions: [], origin };
  if (verRes.notFound) return { found: false, altVersions: [], origin };
  const combined = `${verRes.stdout}\n${verRes.stderr}`;
  const version = spec.parseVersion(combined);
  if (!version && verRes.exitCode !== 0) return { found: false, altVersions: [], origin };
  return { found: true, version, altVersions: spec.altVersions?.(combined) ?? [], origin };
}

function timeoutReason(spec: CommandProbeSpec, defaultTimeoutMs: number): { reason: string; fixHint: string } {
  const seconds = Math.round((spec.timeoutMs ?? defaultTimeoutMs) / 1000);
  return {
    reason: `运行 ${spec.command} ${spec.args.join(" ")} 超过 ${seconds} 秒没有结果`,
    fixHint: "第一次运行有些工具会比较慢，请稍后重新运行 kp check。",
  };
}

/** 版本一致但不是 mise 提供的：不算失败，但换电脑时不会同步 */
function notMiseWarning(origin: ExecutableOrigin | undefined): string | undefined {
  if (!origin || origin.kind === "mise") return undefined;
  const fromLabel = origin.kind === "other" ? origin.path : `${origin.label}（${origin.path}）`;
  return `版本一致，但来自 ${fromLabel}，不是 kitport 装的；团队以后升级版本时，它不会跟着更新。`;
}

function buildOriginHint(origin: ExecutableOrigin | undefined, miseHasWanted: boolean, wantedDesc: string): string {
  if (origin && origin.kind !== "mise") {
    const fromLabel = origin.kind === "other" ? origin.path : `${origin.label}（${origin.path}）`;
    if (miseHasWanted) {
      return `mise 已安装 ${wantedDesc}，但 PATH 中 ${fromLabel} 排在前面（或 mise 未在当前终端激活）。请调整 PATH 顺序或重新激活 mise 后打开新终端。`;
    }
    return `当前执行的是来自 ${fromLabel} 的版本，不是 mise 管理的。请运行 kp apply 安装并激活 mise。`;
  }
  return `请运行 kp apply 安装 ${wantedDesc}，完成后打开新终端再试。`;
}

/** 检查本机实际环境是否与清单一致（只读，不改动电脑） */
export async function checkMachine(
  manifest: ResolvedManifest,
  sys: Sys,
  existingState?: MachineState,
): Promise<CheckReport> {
  const state = existingState ?? (await scanMachine(sys));
  const pkgPlan = planApply(manifest, state).packages;

  const [runtimes, tools] = await Promise.all([
    Promise.all(
      Object.entries(manifest.runtimes).map(async ([name, entry]): Promise<RuntimeCheckItem> => {
        const defaultWanted = entry.versions[0]!;
        const extraWanted = entry.versions.slice(1);
        const miseEntries = state.miseInstalled ? lookupMise(state.miseTools, name).filter((e) => e.installed) : [];
        const miseHasDefault = miseEntries.some((e) => versionMatches(defaultWanted, e));
        const missingExtraVersions = extraWanted.filter((w) => !miseEntries.some((e) => versionMatches(w, e)));

        const spec = RUNTIME_PROBES[name.toLowerCase()];
        if (!spec) {
          const allInMise = miseHasDefault && missingExtraVersions.length === 0;
          return {
            name,
            wanted: entry.versions,
            probed: false,
            ok: allInMise,
            displayName: name,
            failure: allInMise ? undefined : "missing",
            miseHasDefault,
            missingExtraVersions,
            reason: allInMise ? undefined : "mise 中未安装清单要求的版本",
            fixHint: allInMise ? undefined : `请运行 kp apply 安装 ${name} ${entry.versions.join(", ")}`,
            from: entry.from,
          };
        }

        const probe = await probeCommand(sys, spec, RUNTIME_PROBE_TIMEOUT_MS);
        if (probe.timedOut) {
          return {
            name,
            wanted: entry.versions,
            probed: true,
            ok: false,
            origin: probe.origin,
            miseHasDefault,
            missingExtraVersions,
            ...timeoutReason(spec, RUNTIME_PROBE_TIMEOUT_MS),
            displayName: name,
            failure: "timeout",
            from: entry.from,
          };
        }
        if (!probe.found || !probe.version) {
          return {
            name,
            wanted: entry.versions,
            probed: true,
            ok: false,
            origin: probe.origin,
            miseHasDefault,
            missingExtraVersions,
            reason: `未找到命令 ${spec.command}`,
            displayName: name,
            failure: miseHasDefault ? "not-found" : "missing",
            fixHint: miseHasDefault
              ? `mise 已安装 ${defaultWanted}，但当前终端找不到 ${spec.command}（mise 可能未激活）。请激活 mise 并打开新终端。`
              : `请运行 kp apply 安装 ${name} ${entry.versions.join(", ")}`,
            from: entry.from,
          };
        }

        const actualVersion = probe.version;
        const defaultOk = [actualVersion, ...probe.altVersions].some((v) => actualVersionMatches(defaultWanted, v));
        if (!defaultOk) {
          const originDesc = probe.origin
            ? probe.origin.kind === "other"
              ? `，来自 ${probe.origin.path}`
              : `，来自 ${probe.origin.label}`
            : "";
          return {
            name,
            wanted: entry.versions,
            probed: true,
            ok: false,
            actualVersion: probe.version,
            origin: probe.origin,
            miseHasDefault,
            missingExtraVersions,
            reason: `实际版本为 ${probe.version}${originDesc}（清单要求 ${defaultWanted}）`,
            displayName: name,
            failure: "mismatch",
            fixHint: buildOriginHint(probe.origin, miseHasDefault, `${name} ${defaultWanted}`),
            from: entry.from,
          };
        }

        if (missingExtraVersions.length > 0) {
          return {
            name,
            wanted: entry.versions,
            probed: true,
            ok: false,
            actualVersion: probe.version,
            origin: probe.origin,
            miseHasDefault,
            missingExtraVersions,
            reason: `默认版本一致（${probe.version}），但缺少并存版本：${missingExtraVersions.join(", ")}`,
            displayName: name,
            failure: "missing-extra",
            fixHint: `请运行 kp apply 补装 ${name} ${missingExtraVersions.join(", ")}`,
            from: entry.from,
          };
        }

        return {
          name,
          wanted: entry.versions,
          probed: true,
          ok: true,
          actualVersion: probe.version,
          origin: probe.origin,
          miseHasDefault,
          missingExtraVersions: [],
          displayName: name,
          warning: notMiseWarning(probe.origin),
          from: entry.from,
        };
      }),
    ),

    Promise.all(
      Object.entries(manifest.tools).map(async ([name, entry]): Promise<ToolCheckItem> => {
        const miseEntries = state.miseInstalled ? lookupMise(state.miseTools, name).filter((e) => e.installed) : [];
        const miseHasWanted = miseEntries.some((e) => versionMatches(entry.version, e));
        const spec = TOOL_PROBES[name.toLowerCase()];

        if (!spec) {
          return {
            name,
            wanted: entry.version,
            probed: false,
            ok: miseHasWanted,
            displayName: name,
            failure: miseHasWanted ? undefined : "missing",
            miseHasWanted,
            reason: miseHasWanted ? undefined : "mise 中未安装清单要求的版本",
            fixHint: miseHasWanted ? undefined : `请运行 kp apply 安装 ${name}@${entry.version}`,
            from: entry.from,
          };
        }

        const probe = await probeCommand(sys, spec, TOOL_PROBE_TIMEOUT_MS);
        if (probe.timedOut) {
          return {
            name,
            wanted: entry.version,
            probed: true,
            ok: false,
            origin: probe.origin,
            miseHasWanted,
            ...timeoutReason(spec, TOOL_PROBE_TIMEOUT_MS),
            displayName: spec.command,
            failure: "timeout",
            from: entry.from,
          };
        }
        if (!probe.found || !probe.version) {
          return {
            name,
            wanted: entry.version,
            probed: true,
            ok: false,
            origin: probe.origin,
            miseHasWanted,
            reason: `未找到命令 ${spec.command}`,
            displayName: spec.command,
            failure: miseHasWanted ? "not-found" : "missing",
            fixHint: miseHasWanted
              ? `mise 已安装 ${name}@${entry.version}，但当前终端找不到 ${spec.command}（mise 可能未激活）。`
              : `请运行 kp apply 安装 ${name}@${entry.version}`,
            from: entry.from,
          };
        }

        const actualVersion = probe.version;
        const ok = [actualVersion, ...probe.altVersions].some((v) => actualVersionMatches(entry.version, v));
        if (!ok) {
          const originDesc = probe.origin
            ? probe.origin.kind === "other"
              ? `，来自 ${probe.origin.path}`
              : `，来自 ${probe.origin.label}`
            : "";
          return {
            name,
            wanted: entry.version,
            probed: true,
            ok: false,
            actualVersion: probe.version,
            origin: probe.origin,
            miseHasWanted,
            reason: `实际版本为 ${probe.version}${originDesc}（清单要求 ${entry.version}）`,
            displayName: spec.command,
            failure: "mismatch",
            fixHint: buildOriginHint(probe.origin, miseHasWanted, `${name}@${entry.version}`),
            from: entry.from,
          };
        }

        return {
          name,
          wanted: entry.version,
          probed: true,
          ok: true,
          actualVersion: probe.version,
          origin: probe.origin,
          miseHasWanted,
          displayName: spec.command,
          warning: notMiseWarning(probe.origin),
          from: entry.from,
        };
      }),
    ),
  ]);

  const packagesOk = pkgPlan.every((p) => p.status !== "install");
  const runtimesOk = runtimes.every((r) => r.ok);
  const toolsOk = tools.every((t) => t.ok);

  return {
    ok: packagesOk && runtimesOk && toolsOk,
    platform: state.platform,
    sources: manifest.sources,
    miseInstalled: state.miseInstalled,
    warnings: state.warnings,
    packages: pkgPlan,
    runtimes,
    tools,
  };
}

function shortSource(source: string): string {
  if (isGitHubRef(source)) return source;
  return basename(source);
}

function platformLabel(platform: Platform): string {
  if (platform === "windows") return "Windows";
  if (platform === "macos") return "macOS";
  return "Linux";
}

/** 来源的简称，如「nvm 装的」「单独安装」；界面上不出现 mise，统一说 kitport */
function originShort(origin: ExecutableOrigin | undefined): string {
  if (!origin) return "";
  if (origin.kind === "mise") return "kitport 装的";
  if (origin.kind === "other") return "单独安装";
  return `${origin.label} 装的`;
}

/** 可执行文件所在目录（用于「把这个目录移到 PATH 后面」） */
function dirOf(path: string): string {
  return path.replace(/[\\/][^\\/]+$/, "");
}

/** nvm、fnm、Volta、pyenv、Homebrew 这类管理器：多个项目可以合成一条修复步骤 */
function isManager(origin: ExecutableOrigin | undefined): origin is ExecutableOrigin {
  return !!origin && origin.kind !== "mise" && origin.kind !== "other";
}

type AnyItem = (RuntimeCheckItem | ToolCheckItem) & { kind: "runtime" | "tool" };

function wantedOf(item: AnyItem): string {
  return item.kind === "runtime" ? (item as RuntimeCheckItem).wanted[0]! : (item as ToolCheckItem).wanted;
}

function padRows(rows: [string, string][]): string[] {
  const width = Math.max(...rows.map(([name]) => name.length));
  return rows.map(([name, text]) => `  ${name.padEnd(width)}   ${text}`);
}

export interface FormatCheckOptions {
  /** 修复步骤里 kp apply 用的清单地址（用户输入的原样），默认「<清单>」 */
  manifestRef?: string;
}

/**
 * 把检查报告整理成面向用户的中文输出：
 * 按「要处理 ✗ → 可留意 ⚠ → 正常 ✓ → 不适用 —」分组；原因相同的问题合成一步修复；界面上不出现 mise。
 */
export function formatCheckReport(report: CheckReport, options: FormatCheckOptions = {}): string {
  const ref = options.manifestRef ?? "<清单>";
  const lines: string[] = [];
  lines.push(`环境检查（清单：${report.sources.map(shortSource).join(" → ")}）`);

  if (report.warnings.length > 0) {
    lines.push("");
    for (const w of report.warnings) lines.push(`⚠ ${w}`);
    lines.push("  以下结果可能不准确。");
  }

  const items: AnyItem[] = [
    ...report.runtimes.map((r) => ({ ...r, kind: "runtime" as const })),
    ...report.tools.map((t) => ({ ...t, kind: "tool" as const })),
  ];
  const missingPkgs = report.packages.filter((p) => p.status === "install");
  const failed = items.filter((i) => !i.ok);
  const warned = items.filter((i) => i.ok && i.warning);
  const okNames = [
    ...report.packages.filter((p) => p.status === "installed").map((p) => p.id),
    ...items.filter((i) => i.ok && !i.warning).map((i) => (i.probed ? i.displayName : `${i.displayName}（未检查实际版本）`)),
  ];
  const unsupported = report.packages.filter((p) => p.status === "unsupported").map((p) => p.id);

  // ---- 修复步骤：相同原因合成一步 ----
  const steps: string[] = [];
  /** 管理器（如 nvm）对应的步骤序号，⚠ 里同一管理器的项目会注明「上面第 N 步会一起解决」 */
  const managerStep = new Map<string, number>();

  const byManager = new Map<string, { origin: ExecutableOrigin; names: string[] }>();
  for (const i of failed) {
    if (i.failure === "mismatch" && isManager(i.origin)) {
      const g = byManager.get(i.origin.kind) ?? { origin: i.origin, names: [] };
      g.names.push(i.displayName);
      byManager.set(i.origin.kind, g);
    }
  }
  for (const i of warned) {
    if (isManager(i.origin) && byManager.has(i.origin.kind)) byManager.get(i.origin.kind)!.names.push(i.displayName);
  }
  for (const [kind, g] of byManager) {
    steps.push(
      `PATH 里 ${g.origin.label} 排在 kitport 前面，影响 ${g.names.join("、")}。\n` +
        `     把 ${dirOf(g.origin.path)} 移到 PATH 后面，或卸载 ${g.origin.label}，然后打开新终端。`,
    );
    managerStep.set(kind, steps.length);
  }

  for (const i of failed) {
    if (i.failure === "mismatch" && i.origin?.kind === "other") {
      steps.push(
        `${i.displayName} 用的是单独安装的 ${i.origin.path}。\n` +
          `     把 ${dirOf(i.origin.path)} 移到 PATH 后面，或卸载它，然后打开新终端。`,
      );
    }
  }

  const notFound = failed.filter((i) => i.failure === "not-found").map((i) => i.displayName);
  if (notFound.length > 0) {
    steps.push(`kitport 已装好 ${notFound.join("、")}，但当前终端找不到。请打开新终端再试；还不行就运行 kp apply ${ref}。`);
  }

  // 需要 kp apply 补装的：没装的软件、没装的版本、缺少的并存版本，以及 kitport 里也没有对应版本的不一致项
  const toInstall: string[] = [
    ...missingPkgs.map((p) => p.id),
    ...failed.flatMap((i) => {
      if (i.failure === "missing") return [`${i.displayName} ${wantedOf(i)}`];
      if (i.failure === "missing-extra") return [`${i.displayName} ${(i as RuntimeCheckItem).missingExtraVersions.join("、")}`];
      if (i.failure === "mismatch") {
        const has = i.kind === "runtime" ? (i as RuntimeCheckItem).miseHasDefault : (i as ToolCheckItem).miseHasWanted;
        return has ? [] : [`${i.displayName} ${wantedOf(i)}`];
      }
      return [];
    }),
  ];
  if (toInstall.length > 0) steps.push(`运行 kp apply ${ref} 补装 ${toInstall.join("、")}。`);

  const timedOut = failed.filter((i) => i.failure === "timeout");
  if (timedOut.length > 0) {
    steps.push(
      `检查 ${timedOut.map((i) => i.displayName).join("、")} 时超时（第一次运行有些工具比较慢），请稍后重新运行 kp check ${ref}。`,
    );
  }

  // ---- ✗ 要处理 ----
  const failCount = missingPkgs.length + failed.length;
  if (failCount > 0) {
    lines.push("");
    lines.push(`✗ ${failCount} 项和清单不一致`);
    lines.push("");
    const rows: [string, string][] = [
      ...missingPkgs.map((p): [string, string] => [p.id, "未安装"]),
      ...failed.map((i): [string, string] => {
        const wanted = wantedOf(i);
        switch (i.failure) {
          case "mismatch": {
            const from = originShort(i.origin);
            return [i.displayName, `要求 ${wanted}，实际 ${i.actualVersion}${from ? `（${from}）` : ""}`];
          }
          case "missing-extra": {
            const r = i as RuntimeCheckItem;
            return [i.displayName, `缺少 ${r.missingExtraVersions.join("、")}（${wanted} 正常）`];
          }
          case "not-found":
            return [i.displayName, "当前终端找不到"];
          case "timeout":
            return [i.displayName, `检查超时（${i.reason ?? ""}）`];
          default:
            return [i.displayName, `未安装（要求 ${wanted}）`];
        }
      }),
    ];
    lines.push(...padRows(rows));
    lines.push("");
    lines.push("  怎么修：");
    steps.forEach((step, n) => lines.push(`  ${n + 1}. ${step}`));
  }

  // ---- ⚠ 可留意 ----
  if (warned.length > 0) {
    lines.push("");
    lines.push(`⚠ ${warned.length} 项版本正确，但不是 kitport 装的`);
    lines.push("");
    lines.push(
      ...padRows(
        warned.map((i): [string, string] => {
          const step = i.origin ? managerStep.get(i.origin.kind) : undefined;
          const note = step ? `，上面第 ${step} 步会一起解决` : "";
          return [i.displayName, `${i.actualVersion}（${originShort(i.origin)}${note}）`];
        }),
      ),
    );
    lines.push("");
    lines.push(`  现在可以正常使用。但团队以后升级版本时，${warned.length > 1 ? "这几项" : "它"}不会跟着更新。`);
    lines.push(`  想交给 kitport 管理：卸载单独安装的那一份，再运行 kp apply ${ref}。`);
  }

  // ---- ✓ 正常 / — 不适用 ----
  if (okNames.length > 0) {
    lines.push("");
    lines.push(`✓ ${okNames.length} 项正常：${okNames.join("、")}`);
  }
  if (unsupported.length > 0) {
    lines.push(`${okNames.length > 0 ? "" : "\n"}— ${unsupported.length} 项不适用于 ${platformLabel(report.platform)}：${unsupported.join("、")}`);
  }
  if (failCount === 0 && warned.length === 0 && okNames.length === 0 && unsupported.length === 0) {
    lines.push("");
    lines.push("清单为空，没有需要检查的内容。");
  }

  return lines.join("\n");
}
