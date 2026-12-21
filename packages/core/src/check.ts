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

export interface RuntimeCheckItem {
  name: string;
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
  return `版本一致，但来自 ${fromLabel}，不是 mise 管理的，换电脑时不会同步。`;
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

/** 把检查报告整理成面向用户的中文输出 */
export function formatCheckReport(report: CheckReport): string {
  const lines: string[] = [];
  lines.push("环境检查结果");
  lines.push(`  系统：${platformLabel(report.platform)}`);
  lines.push(`  清单：${report.sources.map(shortSource).join(" → ")}`);

  if (report.warnings.length > 0) {
    lines.push("");
    lines.push("警告：");
    for (const w of report.warnings) lines.push(`  ⚠ ${w}`);
  }

  if (report.packages.length > 0) {
    lines.push("");
    lines.push("软件：");
    for (const pkg of report.packages) {
      const src = `（来自 ${shortSource(pkg.from)}）`;
      if (pkg.status === "installed") {
        lines.push(`  ✓ ${pkg.id}  已安装 ${src}`);
      } else if (pkg.status === "install") {
        lines.push(`  ✗ ${pkg.id}  未安装  [${pkg.installer!.kind}: ${pkg.installer!.name}] ${src}`);
        lines.push(`      修复：运行 kp apply 安装`);
      } else {
        lines.push(`  — ${pkg.id}  ${platformLabel(report.platform)} 上不适用 ${src}`);
      }
    }
  }

  if (report.runtimes.length > 0) {
    lines.push("");
    lines.push("运行环境：");
    for (const rt of report.runtimes) {
      const src = `（来自 ${shortSource(rt.from)}）`;
      const wantedStr = rt.wanted.join(", ");
      if (rt.ok) {
        if (!rt.probed) {
          lines.push(`  ✓ ${rt.name} ${wantedStr}  mise 已安装（未检查实际版本） ${src}`);
        } else if (rt.warning) {
          lines.push(`  ⚠ ${rt.name} ${wantedStr}  实际 ${rt.actualVersion} ${src}`);
          lines.push(`      注意：${rt.warning}`);
        } else {
          lines.push(`  ✓ ${rt.name} ${wantedStr}  实际 ${rt.actualVersion} ${src}`);
        }
      } else {
        lines.push(`  ✗ ${rt.name} ${wantedStr}  ${rt.reason ?? "不一致"} ${src}`);
        if (rt.fixHint) lines.push(`      修复：${rt.fixHint}`);
      }
    }
  }

  if (report.tools.length > 0) {
    lines.push("");
    lines.push("命令行工具：");
    for (const t of report.tools) {
      const src = `（来自 ${shortSource(t.from)}）`;
      if (t.ok) {
        if (!t.probed) {
          lines.push(`  ✓ ${t.name}@${t.wanted}  mise 已安装（未检查实际版本） ${src}`);
        } else if (t.warning) {
          lines.push(`  ⚠ ${t.name}@${t.wanted}  实际 ${t.actualVersion} ${src}`);
          lines.push(`      注意：${t.warning}`);
        } else {
          lines.push(`  ✓ ${t.name}@${t.wanted}  实际 ${t.actualVersion} ${src}`);
        }
      } else {
        lines.push(`  ✗ ${t.name}@${t.wanted}  ${t.reason ?? "不一致"} ${src}`);
        if (t.fixHint) lines.push(`      修复：${t.fixHint}`);
      }
    }
  }

  const passCount =
    report.packages.filter((p) => p.status === "installed").length +
    report.runtimes.filter((r) => r.ok).length +
    report.tools.filter((t) => t.ok).length;
  const failCount =
    report.packages.filter((p) => p.status === "install").length +
    report.runtimes.filter((r) => !r.ok).length +
    report.tools.filter((t) => !t.ok).length;
  const skipCount = report.packages.filter((p) => p.status === "unsupported").length;
  const warnCount =
    report.runtimes.filter((r) => r.ok && r.warning).length + report.tools.filter((t) => t.ok && t.warning).length;

  lines.push("");
  const extra =
    (warnCount > 0 ? `，其中 ${warnCount} 项不是 mise 管理的` : "") +
    (skipCount > 0 ? `，${skipCount} 项当前系统不适用` : "");
  if (failCount === 0) {
    lines.push(`${warnCount > 0 ? "⚠" : "✓"} 全部一致（${passCount} 项通过${extra}）。`);
  } else {
    lines.push(`✗ 发现 ${failCount} 项不一致（${passCount} 项通过${extra}）。`);
  }

  return lines.join("\n");
}
