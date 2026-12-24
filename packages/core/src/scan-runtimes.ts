// 扫描本机「当前正在用的」运行环境和全局命令行工具，整理成清单能直接用的写法（只读，不改动电脑）。
// 固定在用户主目录（sys.homeDir）下运行命令，避免项目目录的配置影响结果。
import {
  locateExecutable,
  probeCommand,
  RUNTIME_PROBE_TIMEOUT_MS,
  RUNTIME_PROBES,
  stripVendor,
  type ExecutableOrigin,
  type ProbeResult,
} from "./check.ts";
import { MANIFEST_VERSION, scanNpmGlobals, type ScannedTool } from "./npm-globals.ts";
import { parseMiseList, type InstalledMiseEntry } from "./scan.ts";
import { cachedExec } from "./scan-cache.ts";
import type { Sys } from "./sys.ts";

export interface ScannedRuntime {
  /** 清单 runtimes 的键，如 node */
  name: string;
  /** 清单里的版本写法，如 22.11.0、zulu-21 */
  version: string;
  /** 本机的完整版本；和 version 相同时不写 */
  actual?: string;
  /** 由谁管理（nvm、mise、Homebrew 等）；直接安装的不写 */
  origin?: string;
  /** 给用户看的文字，如 Java Zulu 21.0.5 */
  label: string;
}

export type { ScannedTool };

export interface RuntimeScan {
  runtimes: ScannedRuntime[];
  tools: ScannedTool[];
  /** 没能列入的项目和原因（为空表示扫描正常） */
  warnings: string[];
}

type MiseTools = Record<string, InstalledMiseEntry[]>;

const MISE_TIMEOUT_MS = 15000;

const RUNTIME_LABELS: Record<string, string> = { node: "Node", java: "Java", python: "Python", go: "Go" };

interface JavaVendor {
  /** mise 的发行版名称 */
  id: string;
  label: string;
  /** mise 能安装的最低主版本 */
  min: number;
}

/** 读 `java -XshowSettings:properties` 里的一项 */
function javaProperty(output: string, key: string): string {
  const line = output.split(/\r?\n/).find((l) => l.trim().startsWith(`${key} = `));
  return line ? line.slice(line.indexOf("=") + 1).trim() : "";
}

/**
 * 判断 Java 发行版。只看厂商相关的几项，不能搜索整个输出：里面有 PATH，会出现无关的厂商名。
 * 认不出时返回 undefined，不猜：猜错会在其他电脑上装成别的发行版。
 */
export function detectJavaVendor(output: string): JavaVendor | undefined {
  const vendor = javaProperty(output, "java.vendor");
  const build = javaProperty(output, "java.vendor.version");
  // 这两种是基于 GraalVM 的另外的发行版，厂商名却和 Liberica、Temurin 等相同
  if (/mandrel|\bNIK\b/i.test(build)) return undefined;
  if (/^Azul/i.test(vendor)) return { id: "zulu", label: "Zulu", min: 6 };
  if (/^(Eclipse Adoptium|Temurin)/i.test(vendor)) return { id: "temurin", label: "Temurin", min: 8 };
  if (/^Amazon/i.test(vendor)) return { id: "corretto", label: "Corretto", min: 8 };
  if (/^Microsoft/i.test(vendor)) return { id: "microsoft", label: "Microsoft", min: 11 };
  if (/^BellSoft/i.test(vendor)) return { id: "liberica", label: "Liberica", min: 8 };
  if (/^SAP/i.test(vendor)) return { id: "sapmachine", label: "SapMachine", min: 11 };
  if (/^JetBrains/i.test(vendor)) return { id: "jetbrains", label: "JetBrains", min: 17 };
  if (/^GraalVM Community/i.test(vendor)) return { id: "graalvm-community", label: "GraalVM Community", min: 17 };
  if (/^IBM/i.test(vendor) && /OpenJ9/i.test(javaProperty(output, "java.vm.name"))) {
    return { id: "semeru-openj9", label: "Semeru", min: 8 };
  }
  if (/^Oracle/i.test(vendor)) {
    if (/GraalVM/i.test(build)) return { id: "oracle-graalvm", label: "Oracle GraalVM", min: 17 };
    return /^java version/m.test(output)
      ? { id: "oracle", label: "Oracle", min: 17 }
      : { id: "openjdk", label: "OpenJDK", min: 11 };
  }
  return undefined;
}

const activeEntry = (entries: InstalledMiseEntry[] = []) => entries.find((e) => e.installed && e.active);

/** 直接安装的（kind 为 other）没有管理器，不写来源 */
const originLabel = (origin: ExecutableOrigin | undefined) => (origin && origin.kind !== "other" ? origin.label : undefined);

type RuntimeResult = { runtime?: ScannedRuntime; warning?: string };

/** 没有可用的版本号时的说明；没装时两项都为空 */
function withoutVersion(label: string, probe: ProbeResult): RuntimeResult {
  if (!probe.found) return {};
  return { warning: `${label} 没有列入：${probe.timedOut ? "读取版本超时" : "读不出版本号"}` };
}

async function scanJava(sys: Sys, mise: Promise<MiseTools>): Promise<RuntimeResult> {
  let output = "";
  const spec = {
    ...RUNTIME_PROBES.java!,
    args: ["-XshowSettings:properties", "-version"],
    parseVersion: (out: string) => {
      output = out;
      return RUNTIME_PROBES.java!.parseVersion(out);
    },
  };
  const probe = await probeCommand(sys, spec, RUNTIME_PROBE_TIMEOUT_MS);
  if (!probe.version) return withoutVersion("Java", probe);

  const actual = stripVendor(probe.version);
  const major = actual.match(/^\d+/)?.[0];
  if (!major) return withoutVersion("Java", { ...probe, version: undefined });
  const vendor = detectJavaVendor(output);
  const origin = originLabel(probe.origin);
  const label = `Java ${vendor ? `${vendor.label} ` : ""}${actual}`;

  // mise 装的以它记录的发行版为准（能区分 zulu-javafx 这类变体）
  if (probe.origin?.kind === "mise") {
    const recorded = activeEntry((await mise).java)?.version.match(/^(?:[a-z][a-z0-9-]*-)?\d+/i)?.[0];
    if (recorded) return { runtime: { name: "java", version: recorded, origin, label } };
  }
  if (!vendor) {
    return { warning: `Java ${actual} 没有列入：认不出是哪个发行版。需要的话，请在清单里自己写，如 java: "temurin-${major}"` };
  }
  if (Number(major) < vendor.min) return { warning: `${label} 没有列入：kitport 装不了这个发行版的 Java ${major}` };
  // 只写到主版本：java -version 显示的版本号和 mise 的不一定相同（如 Zulu），写全了反而装不上
  return { runtime: { name: "java", version: `${vendor.id}-${major}`, origin, label } };
}

/** macOS / Linux 上常常只有 python3 命令；/usr/bin 里的是系统自带的，不算用户装的（没装开发工具的 Mac 上运行它还会弹出安装窗口） */
async function probePython(sys: Sys): Promise<ProbeResult> {
  const spec = RUNTIME_PROBES.python!;
  if (sys.platform === "windows") return probeCommand(sys, spec, RUNTIME_PROBE_TIMEOUT_MS);
  for (const command of ["python", "python3"]) {
    const located = await locateExecutable(sys, command);
    if (!located || located.path.startsWith("/usr/bin/")) continue;
    const probe = await probeCommand(sys, { ...spec, command }, RUNTIME_PROBE_TIMEOUT_MS);
    if (probe.found) return probe;
  }
  return { found: false, altVersions: [] };
}

async function scanRuntime(sys: Sys, name: string, mise: Promise<MiseTools>): Promise<RuntimeResult> {
  if (name === "java") return scanJava(sys, mise);
  const label = RUNTIME_LABELS[name] ?? name;
  const probe = name === "python" ? await probePython(sys) : await probeCommand(sys, RUNTIME_PROBES[name]!, RUNTIME_PROBE_TIMEOUT_MS);
  if (!probe.version) return withoutVersion(label, probe);
  const runtime = { name, version: probe.version, origin: originLabel(probe.origin), label: `${label} ${probe.version}` };
  // Python 只写到次版本：有的补丁版本（如 3.11.2）mise 在 Windows 上没有，写全了另一台电脑会装不上
  const minor = name === "python" && probe.version.match(/^\d+\.\d+(?=\.)/)?.[0];
  return { runtime: minor ? { ...runtime, version: minor, actual: probe.version } : runtime };
}

async function readMise(sys: Sys, warnings: string[]): Promise<MiseTools> {
  const res = await cachedExec(sys, "mise", ["ls", "--json"], { cwd: sys.homeDir, timeoutMs: MISE_TIMEOUT_MS });
  if (res.exitCode === 0) return parseMiseList(res.stdout);
  if (!res.notFound) warnings.push(`无法读取 mise 管理的工具：${res.timedOut ? "超时" : `退出码 ${res.exitCode}`}`);
  return {};
}

/** 扫描当前在用的运行环境和命令行工具；一项失败只写进 warnings，不影响其他项 */
export async function scanRuntimes(sys: Sys): Promise<RuntimeScan> {
  const miseWarnings: string[] = [];
  const mise = readMise(sys, miseWarnings).catch((): MiseTools => {
    miseWarnings.push("无法读取 mise 管理的工具");
    return {};
  });
  const names = Object.keys(RUNTIME_PROBES);
  const [results, npm, miseTools] = await Promise.all([
    Promise.all(
      names.map((name) =>
        scanRuntime(sys, name, mise).catch((): RuntimeResult => ({ warning: `${RUNTIME_LABELS[name] ?? name} 没有列入：扫描失败` })),
      ),
    ),
    scanNpmGlobals(sys).catch(() => ({ tools: [] as ScannedTool[], warnings: ["npm 全局工具没有列入：读不了全局目录"] })),
    mise,
  ]);

  const runtimes = results.flatMap((r) => r.runtime ?? []);
  const warnings = results.flatMap((r) => r.warning ?? []);
  const tools = new Map(npm.tools.map((t) => [t.name, t]));
  for (const [name, entries] of Object.entries(miseTools)) {
    // 能直接探测的运行环境以实际运行的为准，不看 mise 的记录
    const version = activeEntry(entries)?.version;
    if (!version || names.includes(name)) continue;
    if (!MANIFEST_VERSION.test(version)) warnings.push(`${name} 没有列入：版本「${version}」不是具体的版本号`);
    else if (name.includes(":")) tools.set(name, { name, version });
    else runtimes.push({ name, version, origin: "mise", label: `${name} ${version}` });
  }

  return {
    runtimes,
    tools: [...tools.values()].sort((a, b) => (a.name < b.name ? -1 : 1)),
    warnings: [...warnings, ...npm.warnings, ...miseWarnings],
  };
}
