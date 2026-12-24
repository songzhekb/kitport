// kp check 核心逻辑：检查软件是否已安装，以及运行环境/命令行工具「实际执行到的版本」是否与清单一致。
// 固定在用户主目录（sys.homeDir）下运行版本命令，避免项目目录的 .mise.toml 干扰全局检查。
import { appName } from "./apps.ts";
import { defaultFixFor, planApply, versionMatches, type PackagePlanItem } from "./apply.ts";
import { pathContainsDir, placeholderFix, SYSTEM_ENV_KEY, WINDOWS_USER_ENV_KEY, type PlaceholderFix } from "./deps.ts";
import { lookupMiseEntries, platformLabel, shortSource, VERSION_MANAGER_PATTERNS, type ManagerPattern } from "./common.ts";
import { scanNpmGlobals } from "./npm-globals.ts";
import type { ResolvedManifest } from "./manifest.ts";
import { cachedExec } from "./scan-cache.ts";
import { scanFor, type MachineState } from "./scan.ts";
import type { Platform, Sys } from "./sys.ts";

export type OriginKind = "mise" | ManagerPattern["kind"] | "homebrew" | "windows-store" | "other";

export interface ExecutableOrigin {
  kind: OriginKind;
  label: string;
  path: string;
  /** 所在目录写在哪个 PATH 里（仅 Windows；都不在时为 undefined，如只在当前终端里临时加的） */
  pathScope?: "system" | "user" | "both";
}


/**
 * 标出每个来源的目录在系统 PATH 还是用户 PATH 里：Windows 总是把系统 PATH 排在用户 PATH 前面，
 * 而 kitport 只写用户 PATH，所以抢先的目录在系统 PATH 里时，调整用户 PATH 没有用。
 */
async function markPathScopes(sys: Sys, origins: ExecutableOrigin[]): Promise<void> {
  if (sys.platform !== "windows" || origins.length === 0) return;
  const [system, user] = await Promise.all(
    [SYSTEM_ENV_KEY, WINDOWS_USER_ENV_KEY].map(async (key) => String((await sys.readRegistryValue(key, "Path")) ?? "")),
  );
  for (const origin of origins) {
    const inPath = (value: string | undefined) => pathContainsDir(value, dirOf(origin.path), (n) => sys.env(n));
    const [inSystem, inUser] = [inPath(system), inPath(user)];
    origin.pathScope = inSystem && inUser ? "both" : inSystem ? "system" : inUser ? "user" : undefined;
  }
}

export interface CommandProbeSpec {
  command: string;
  args: string[];
  parseVersion: (output: string) => string | undefined;
  /** 同一个版本的其他写法（如 Zulu 自己的版本号），任一写法匹配清单即可 */
  altVersions?: (output: string) => string[];
}

export const RUNTIME_PROBE_TIMEOUT_MS = 10000;
/** sf 这类 Node 写的工具冷启动较慢 */
const TOOL_PROBE_TIMEOUT_MS = 15000;

/**
 * 不一致的类型，决定修复步骤怎么写：
 * - missing：没装（交给 kp apply）
 * - mismatch：装了但实际运行的版本不对
 * - missing-extra：默认版本对，缺少并存的其他版本
 * - not-found：kitport 已装好，但当前终端找不到命令
 * - not-default：kitport 已装好，但没有设为默认版本，命令运行不了
 * - timeout：版本命令超时
 */
export type CheckFailure = "missing" | "mismatch" | "missing-extra" | "not-found" | "not-default" | "timeout";

export interface RuntimeCheckItem {
  name: string;
  /** 显示用的名称（命令行工具显示命令名，如 sf） */
  displayName: string;
  failure?: CheckFailure;
  /** 清单要求的版本列表（第一个为默认版本） */
  wanted: string[];
  /** 是否查过实际运行的是哪一份；false 表示只查了 mise 的记录 */
  probed: boolean;
  ok: boolean;
  actualVersion?: string;
  origin?: ExecutableOrigin;
  /** mise 中是否已安装清单要求的默认版本 */
  miseHasDefault: boolean;
  /** kitport 已装好清单默认版本，但没有设为全局默认（mise 里没有生效的版本，或生效的是别的版本） */
  miseDefaultUnset?: boolean;
  /** 多版本并存时，mise 中缺失的其余版本 */
  missingExtraVersions: string[];
  reason?: string;
  /** ok 为 true 但需要注意（如不是 mise 管理的）；不影响退出码 */
  warning?: string;
  /** 由用户自己的版本管理器（nvm 等）管理、版本和清单不同：只提醒，ok 为 true */
  managedMismatch?: boolean;
  storeAlias?: PlaceholderFix;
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
  miseDefaultUnset?: boolean;
  reason?: string;
  /** ok 为 true 但需要注意（如不是 mise 管理的）；不影响退出码 */
  warning?: string;
  managedMismatch?: boolean;
  storeAlias?: PlaceholderFix;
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
  /** 用户没有在本机选的（显示用的名称），不算不一致。见 onlySelected */
  unselected?: string[];
  /** 处理时运行的命令；没有时是 kp apply */
  fixCommand?: string;
}

/** Java 8 的 `java -version` 显示 1.8.0_432，清单和 mise 都写 8.0.432 */
function normalizeJavaVersion(version: string): string {
  return version.replace(/^1\.(\d)/, "$1").replace("_", ".");
}

/**
 * 解析 `java -version` 输出，前缀与 mise 的发行版名称一致
 * （Zulu / Temurin / Corretto / GraalVM / Microsoft；其他发行版的输出里没有名称，只返回版本号）
 */
export function parseJavaVersion(output: string): string | undefined {
  const verMatch = output.match(/version\s+"([^"]+)"/i);
  if (!verMatch) return undefined;
  const ver = normalizeJavaVersion(verMatch[1]!.trim());
  if (/zulu/i.test(output)) return `zulu-${ver}`;
  if (/temurin|adoptium/i.test(output)) return `temurin-${ver}`;
  if (/corretto/i.test(output)) return `corretto-${ver}`;
  if (/oracle graalvm/i.test(output)) return `oracle-graalvm-${ver}`;
  if (/graalvm/i.test(output)) return `graalvm-community-${ver}`;
  if (/microsoft/i.test(output)) return `microsoft-${ver}`;
  return ver;
}

/**
 * Zulu 有两套版本号：`java -version` 显示 OpenJDK 版本（21.0.13.1），
 * mise 记录的是 Zulu 自己的版本（zulu-21.54.201.0），对应输出里的 `Zulu21.54+201`（Java 8 是 `Zulu 8.82.0.21`）。
 */
export function parseZuluBuildVersion(output: string): string | undefined {
  const m = output.match(/Zulu\s?(\d+(?:\.\d+)+)(?:\+(\d+))?/i);
  return m ? `zulu-${m[1]}${m[2] ? `.${m[2]}` : ""}` : undefined;
}

/** Corretto 自己的版本号比 OpenJDK 版本多几段：`Corretto-21.0.5.11.1` */
function parseCorrettoBuildVersion(output: string): string | undefined {
  const m = output.match(/Corretto-(\d+(?:\.\d+)+)/i);
  return m ? `corretto-${m[1]}` : undefined;
}

/** 工具没有同名命令时，最多查几个 */
const MAX_LOCATED_COMMANDS = 5;

export const RUNTIME_PROBES: Record<string, CommandProbeSpec> = {
  node: {
    command: "node",
    args: ["-v"],
    parseVersion: (out) => out.match(/v?(\d+\.\d+\.\d+(?:[-+][^\s]+)?)/)?.[1],
  },
  java: {
    command: "java",
    args: ["-version"],
    parseVersion: parseJavaVersion,
    altVersions: (out) => [parseZuluBuildVersion(out), parseCorrettoBuildVersion(out)].filter((v) => v !== undefined),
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
  for (const mgr of VERSION_MANAGER_PATTERNS) {
    if (mgr.markers.some((m) => normalized.includes(m))) {
      return { kind: mgr.kind, label: mgr.label, path: execPath };
    }
  }
  if (normalized.includes("/homebrew/") || normalized.includes("/cellar/")) {
    return { kind: "homebrew", label: "Homebrew", path: execPath };
  }
  if (normalized.includes("/windowsapps/")) {
    return { kind: "windows-store", label: "Microsoft Store", path: execPath };
  }
  return { kind: "other", label: execPath, path: execPath };
}

/** 去掉发行版前缀：graalvm-community-21.0.2 → 21.0.2 */
export function stripVendor(version: string): string {
  return version.replace(/^[a-z][a-z-]*-(?=\d)/i, "");
}

/**
 * 判断实际执行到的版本是否满足清单要求：
 * - 支持与 mise 相同的前缀段匹配（`"3.12"` 匹配 `"3.12.10"`，`"zulu-21"` 匹配 `"zulu-21.0.13.0.3"`）
 * - 对不带发行版前缀的要求（如 `"21"`），也能匹配带发行版前缀的实际输出（`"zulu-21.0.13.0.3"`）
 */
export function actualVersionMatches(wanted: string, actual: string): boolean {
  if (wanted === "latest") return actual.trim() !== "";
  // 「+」后面是构建号（temurin-21.0.5+11.0.LTS），版本命令显示的格式不同，不参与比较
  const w = wanted.toLowerCase().replace(/\+.*$/, "");
  const a = actual.toLowerCase().replace(/\+.*$/, "");
  if (a === w || a.startsWith(`${w}.`) || a.startsWith(`${w}-`)) return true;
  // 末尾的 .0 不影响版本（zulu-21.54.201.0 与 zulu-21.54.201 相同）
  const trimZeros = (v: string) => v.replace(/(\.0)+$/, "");
  if (trimZeros(a) === trimZeros(w)) return true;
  // 清单没指定发行版（纯数字开头，如 "21"），而实际输出带发行版前缀（如 "zulu-21.0.13"）
  if (/^\d/.test(w)) {
    const stripped = stripVendor(a);
    if (stripped === w || stripped.startsWith(`${w}.`) || stripped.startsWith(`${w}-`)) return true;
  }
  return false;
}

export async function locateExecutable(sys: Sys, command: string): Promise<ExecutableOrigin | undefined> {
  const locator = sys.platform === "windows" ? "where" : "which";
  const res = await cachedExec(sys, locator, [command], { cwd: sys.homeDir, timeoutMs: 5000 });
  if (res.exitCode !== 0) return undefined;
  const first = res.stdout
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find((l) => l !== "");
  if (!first) return undefined;
  return classifyExecutableOrigin(first);
}

export interface ProbeResult {
  found: boolean;
  timedOut?: boolean;
  version?: string;
  /** version 以外、同一版本的其他写法 */
  altVersions: string[];
  origin?: ExecutableOrigin;
}

export async function probeCommand(sys: Sys, spec: CommandProbeSpec, timeoutMs: number): Promise<ProbeResult> {
  const run = () => cachedExec(sys, spec.command, spec.args, { cwd: sys.homeDir, timeoutMs });
  const [firstRes, origin] = await Promise.all([run(), locateExecutable(sys, spec.command)]);
  // 刚装好的工具第一次运行可能很慢（例如杀毒软件在扫描），超时后再试一次
  const verRes = firstRes.timedOut ? await run() : firstRes;
  if (verRes.timedOut) return { found: true, timedOut: true, altVersions: [], origin };
  if (verRes.notFound) return { found: false, altVersions: [], origin };
  // 失败时不能从输出里找版本号：mise 没设默认版本时会报「Run `mise use -g node@22.11.0`…」，里面的版本并没有在运行
  if (verRes.exitCode !== 0) return { found: false, altVersions: [], origin };
  const combined = `${verRes.stdout}\n${verRes.stderr}`;
  const version = spec.parseVersion(combined);
  return { found: true, version, altVersions: spec.altVersions?.(combined) ?? [], origin };
}

function timeoutReason(spec: CommandProbeSpec, timeoutMs: number): string {
  const seconds = Math.round(timeoutMs / 1000);
  return `运行 ${spec.command} ${spec.args.join(" ")} 超过 ${seconds} 秒没有结果`;
}

/** nvm、pyenv、rbenv 等：用户自己选择的版本管理方式，kitport 只提醒，不建议卸载或调整 PATH */
function isVersionManager(origin: ExecutableOrigin | undefined): origin is ExecutableOrigin & { kind: ManagerPattern["kind"] } {
  return !!origin && VERSION_MANAGER_PATTERNS.some((m) => m.kind === origin.kind);
}

/** 版本一致但不是 mise 提供的：不算失败，但换电脑时不会同步 */
function notMiseWarning(origin: ExecutableOrigin | undefined): string | undefined {
  if (!origin || origin.kind === "mise" || isVersionManager(origin)) return undefined;
  const fromLabel = origin.kind === "other" ? origin.path : `${origin.label}（${origin.path}）`;
  return `版本一致，但来自 ${fromLabel}，不是 kitport 装的；团队以后升级版本时，它不会跟着更新。`;
}

function originDescription(origin: ExecutableOrigin | undefined): string {
  if (!origin) return "";
  return `，来自 ${origin.kind === "other" ? origin.path : origin.label}`;
}

interface InspectTarget {
  name: string;
  /** 清单要求的版本（第一个为默认版本，其余为并存版本） */
  wanted: string[];
  /** 没有时表示不知道怎么读它的版本，只看实际运行的是不是 mise 装的那份 */
  spec: CommandProbeSpec | undefined;
  timeoutMs: number;
}

interface InspectResult {
  ok: boolean;
  probed: boolean;
  failure?: CheckFailure;
  reason?: string;
  warning?: string;
  managedMismatch?: boolean;
  /** 运行到的是 Windows 自带的占位程序（只会引导去微软商店），真正的程序排在它后面 */
  storeAlias?: PlaceholderFix;
  actualVersion?: string;
  origin?: ExecutableOrigin;
  hasDefault: boolean;
  miseDefaultUnset: boolean;
  missingExtraVersions: string[];
}

interface ProvidedCommands {
  /** 要检查的命令名（不含扩展名） */
  names: string[];
  /** mise 给出的命令所在目录：有些工具（如 rust）不装在 mise 的目录里 */
  dirs: Set<string>;
}

const dirKey = (path: string) => dirOf(path).replace(/\\/g, "/").toLowerCase();

/** 解析 `mise bin-paths --bin-names --json`。有和工具同名的命令时只查它，附带的命令（如 ruby 的 irb）不查 */
export function parseProvidedCommands(jsonText: string, toolName: string, platform: Platform): ProvidedCommands {
  let data: unknown;
  try {
    data = JSON.parse(jsonText);
  } catch {
    data = undefined;
  }
  const names = new Set<string>();
  const dirs = new Set<string>();
  for (const item of Array.isArray(data) ? data : []) {
    if (typeof item?.name !== "string" || typeof item?.path !== "string") continue;
    // Windows 上同名文件有好几个（sf、sf.cmd、sf.ps1），能直接运行的才算
    const name = platform === "windows" ? /^(.+)\.(?:exe|cmd|bat|com)$/i.exec(item.name)?.[1] : item.name;
    if (!name) continue;
    names.add(name);
    dirs.add(dirKey(item.path));
  }
  // aqua:BurntSushi/ripgrep[…] → ripgrep
  const shortName = toolName.replace(/\[.*$/, "").split(/[:/]/).pop()!.toLowerCase();
  const same = [...names].find((n) => n.toLowerCase() === shortName);
  return { names: same ? [same] : [...names].slice(0, MAX_LOCATED_COMMANDS), dirs };
}

/** 不知道怎么读版本的工具：找出它提供的命令，看实际会运行哪一份。查不了时返回 undefined */
async function locateProvided(sys: Sys, name: string, version: string): Promise<{ found: boolean; foreign?: ExecutableOrigin } | undefined> {
  const res = await cachedExec(sys, "mise", ["bin-paths", "--bin-names", "--json", `${name}@${version}`], { cwd: sys.homeDir, timeoutMs: 15000 });
  if (res.exitCode !== 0) return undefined;
  const { names, dirs } = parseProvidedCommands(res.stdout, name, sys.platform);
  if (names.length === 0) return undefined;
  const origins = (await Promise.all(names.map((n) => locateExecutable(sys, n)))).filter((o) => o !== undefined);
  return { found: origins.length > 0, foreign: origins.find((o) => o.kind !== "mise" && !dirs.has(dirKey(o.path))) };
}

async function readPlaceholderFix(sys: Sys): Promise<PlaceholderFix> {
  const [user, system] = await Promise.all([sys.readUserEnv("Path"), sys.readRegistryValue(SYSTEM_ENV_KEY, "Path")]);
  return placeholderFix(sys, user.value, String(system ?? ""));
}

/** 检查一个运行环境或命令行工具（两者规则相同，只是工具没有并存版本） */
async function inspect(sys: Sys, state: MachineState, target: InspectTarget): Promise<InspectResult> {
  const { spec, timeoutMs } = target;
  const [defaultWanted, ...extraWanted] = target.wanted as [string, ...string[]];
  const entries = state.miseInstalled ? lookupMiseEntries(state.miseTools, target.name).filter((e) => e.installed) : [];
  const hasDefault = entries.some((e) => versionMatches(defaultWanted, e));
  const miseDefaultUnset = hasDefault && defaultFixFor(entries, defaultWanted) !== undefined;
  const missingExtraVersions = extraWanted.filter((w) => !entries.some((e) => versionMatches(w, e)));
  const common = { probed: spec !== undefined, hasDefault, miseDefaultUnset, missingExtraVersions };
  const fail = (failure: CheckFailure, reason: string, extra: Partial<InspectResult> = {}): InspectResult => ({
    ...common,
    ...extra,
    ok: false,
    failure,
    reason,
  });

  if (!spec) {
    if (!hasDefault) return fail("missing", "未安装清单要求的版本");
    if (miseDefaultUnset) return fail("not-default", "已安装，但没有设为默认版本");
    const installed = entries.filter((e) => versionMatches(defaultWanted, e));
    const located = await locateProvided(sys, target.name, (installed.find((e) => e.active) ?? installed[0]!).version);
    const probed = located !== undefined;
    if (located && !located.found) return fail("not-found", "当前终端找不到它的命令", { probed });
    const origin = located?.foreign;
    if (isVersionManager(origin)) return { ...common, probed, ok: true, managedMismatch: true, origin };
    if (origin) return fail("mismatch", `实际运行的是 ${origin.path}，不是 kitport 装的`, { probed, origin });
    if (missingExtraVersions.length > 0) return fail("missing-extra", `缺少并存版本：${missingExtraVersions.join(", ")}`, { probed });
    return { ...common, probed, ok: true };
  }

  const probe = await probeCommand(sys, spec, timeoutMs);
  const { origin } = probe;
  if (probe.timedOut) return fail("timeout", timeoutReason(spec, timeoutMs), { origin });
  if (!probe.found || !probe.version) {
    const failure = !hasDefault ? "missing" : miseDefaultUnset ? "not-default" : "not-found";
    // 真正从微软商店安装的能正常显示版本，走不到这里
    const storeAlias = !probe.found && origin?.kind === "windows-store" ? await readPlaceholderFix(sys) : undefined;
    return fail(failure, `未找到命令 ${spec.command}`, { origin, storeAlias });
  }

  const actualVersion = probe.version;
  // 有些 Java 发行版（Liberica、OpenJDK 等）的输出里没有名称：运行的是 mise 的默认版本时，以 mise 记录的发行版为准，只比较数字
  const vendorFromMise =
    origin?.kind === "mise" && hasDefault && !miseDefaultUnset && /^\d/.test(actualVersion);
  const defaultOk =
    [actualVersion, ...probe.altVersions].some((v) => actualVersionMatches(defaultWanted, v)) ||
    (vendorFromMise && actualVersionMatches(stripVendor(defaultWanted), actualVersion));
  // 正在用清单里的另一个版本也算正常：kp sync 不改变电脑原来的默认版本
  const running = defaultOk ? defaultWanted : extraWanted.find((w) => [actualVersion, ...probe.altVersions].some((v) => actualVersionMatches(w, v)));
  if (running !== undefined && target.wanted.length > 1) {
    const missing = target.wanted.filter((w) => w !== running && !entries.some((e) => versionMatches(w, e)));
    // 用户自己装的不接管，其余版本由用户决定
    if (origin?.kind === "mise" && missing.length > 0) {
      return fail("missing-extra", `在用 ${actualVersion}，但缺少并存版本：${missing.join(", ")}`, { origin, actualVersion, missingExtraVersions: missing });
    }
    return { ...common, missingExtraVersions: [], miseDefaultUnset: false, ok: true, origin, actualVersion, warning: notMiseWarning(origin) };
  }
  if (!defaultOk && isVersionManager(origin)) return { ...common, ok: true, managedMismatch: true, origin, actualVersion };
  if (!defaultOk) {
    return fail("mismatch", `实际版本为 ${actualVersion}${originDescription(origin)}（清单要求 ${defaultWanted}）`, { origin, actualVersion });
  }
  return { ...common, ok: true, origin, actualVersion, warning: notMiseWarning(origin) };
}

/** kitport 没装、但已经用 npm 全局装好同样版本的工具，算正常 */
async function acceptNpmGlobals(sys: Sys, tools: ToolCheckItem[]): Promise<ToolCheckItem[]> {
  const candidate = (t: ToolCheckItem) => t.failure === "missing" && t.name.startsWith("npm:");
  if (!tools.some(candidate)) return tools;
  const { tools: globals } = await scanNpmGlobals(sys).catch(() => ({ tools: [] }));
  return tools.map((t) => {
    const found = candidate(t) && globals.find((g) => g.name === t.name && versionMatches(t.wanted, { version: g.version, installed: true, active: true }));
    return found ? { ...t, ok: true, probed: true, actualVersion: found.version, failure: undefined, reason: undefined } : t;
  });
}

/** 检查本机实际环境是否与清单一致（只读，不改动电脑） */
export async function checkMachine(
  manifest: ResolvedManifest,
  sys: Sys,
  existingState?: MachineState,
): Promise<CheckReport> {
  const state = existingState ?? (await scanFor(sys, manifest));
  const packages = planApply(manifest, state).packages;

  const [runtimes, inspected] = await Promise.all([
    Promise.all(
      Object.entries(manifest.runtimes).map(async ([name, entry]): Promise<RuntimeCheckItem> => {
        const spec = RUNTIME_PROBES[name.toLowerCase()];
        const { hasDefault, ...result } = await inspect(sys, state, {
          name,
          wanted: entry.versions,
          spec,
          timeoutMs: RUNTIME_PROBE_TIMEOUT_MS,
        });
        return { ...result, name, displayName: name, wanted: entry.versions, miseHasDefault: hasDefault, from: entry.from };
      }),
    ),
    Promise.all(
      Object.entries(manifest.tools).map(async ([name, entry]): Promise<ToolCheckItem> => {
        const spec = TOOL_PROBES[name.toLowerCase()];
        const { hasDefault, missingExtraVersions: _, ...result } = await inspect(sys, state, {
          name,
          wanted: [entry.version],
          spec,
          timeoutMs: TOOL_PROBE_TIMEOUT_MS,
        });
        return { ...result, name, displayName: spec?.command ?? name, wanted: entry.version, miseHasWanted: hasDefault, from: entry.from };
      }),
    ),
  ]);

  const tools = await acceptNpmGlobals(sys, inspected);

  const foreignOrigins = [...runtimes, ...tools].flatMap((i) => (i.origin && i.origin.kind !== "mise" ? [i.origin] : []));
  await markPathScopes(sys, foreignOrigins);

  return {
    ok: isOk({ packages, runtimes, tools }),
    platform: state.platform,
    sources: manifest.sources,
    miseInstalled: state.miseInstalled,
    warnings: state.warnings,
    packages,
    runtimes,
    tools,
  };
}

/**
 * 本机用 kp sync 选过要装什么：没装的当作没有选，不算不一致。failed 是上次选了但没装成功的，写法如 packages:jq，仍然算。
 */
export function onlySelected(report: CheckReport, failed: string[]): CheckReport {
  const skipped = (key: string) => !failed.includes(key);
  const packages = report.packages.filter((p) => p.status === "install" && skipped(`packages:${p.id}`));
  // 用着自己装的其他版本、kitport 没装清单的版本，也是没有选
  const items = allItems(report).filter((i) => !i.ok && (i.failure === "missing" || (isShadowed(i) && !hasWanted(i))) && skipped(`${i.kind}s:${i.name}`));
  const kept = (kind: AnyItem["kind"]) => (item: { name: string }) => !items.some((i) => i.kind === kind && i.name === item.name);
  const next: CheckReport = {
    ...report,
    packages: report.packages.filter((p) => !packages.includes(p)),
    runtimes: report.runtimes.filter(kept("runtime")),
    tools: report.tools.filter(kept("tool")),
    unselected: [...packages.map((p) => p.id), ...items.map((i) => i.displayName)],
    fixCommand: "kp sync",
  };
  return { ...next, ok: isOk(next) };
}

const isOk = ({ packages, runtimes, tools }: Pick<CheckReport, "packages" | "runtimes" | "tools">) => packages.every((p) => p.status !== "install") && [...runtimes, ...tools].every((i) => i.ok);

/** 来自哪里；界面上不出现 mise，统一说 kitport */
function originText(origin: ExecutableOrigin | undefined): string {
  if (!origin) return "";
  if (origin.kind === "mise") return "（kitport 装的）";
  return `（${origin.kind === "other" ? origin.path : `${origin.label} 装的`}）`;
}

function dirOf(path: string): string {
  return path.replace(/[\\/][^\\/]+$/, "");
}

/** 接在「的」后面：正在用的版本号；不知道怎么读版本的工具只说「版本」 */
const versionInUse = (item: AnyItem) => (item.actualVersion ? ` ${item.actualVersion}` : "版本");

/** 现在用的是什么、来自哪里 */
const inUseText = (item: AnyItem) => `${item.actualVersion ? ` ${item.actualVersion}` : "本机原来的版本"}${originText(item.origin)}`;

type AnyItem = (RuntimeCheckItem | ToolCheckItem) & { kind: "runtime" | "tool" };

function wantedOf(item: AnyItem): string {
  return item.kind === "runtime" ? (item as RuntimeCheckItem).wanted[0]! : (item as ToolCheckItem).wanted;
}

/** kitport 已经装好清单的版本（不一定生效） */
function hasWanted(item: AnyItem): boolean {
  return item.kind === "runtime" ? (item as RuntimeCheckItem).miseHasDefault : (item as ToolCheckItem).miseHasWanted;
}

/** 实际用的是电脑上原来那份：清单的版本装好了也不会生效，要用户自己处理 */
function isShadowed(item: AnyItem): boolean {
  return item.failure === "mismatch" && item.origin !== undefined && item.origin.kind !== "mise";
}

/** 已装好并设为默认：再运行 kp apply 也不会有变化 */
const isReady = (item: AnyItem) => hasWanted(item) && !item.miseDefaultUnset;

/** 被 Windows 自带的假程序挡住 */
const isBlocked = (item: AnyItem) => item.failure === "not-found" && item.storeAlias !== undefined;

/** 每个来源目录一步：卸载原来那份，或调整 PATH */
function pathSteps(items: AnyItem[]): string[] {
  const groups = new Map<string, { origin: ExecutableOrigin; names: string[] }>();
  for (const i of items.filter(isShadowed)) {
    const key = dirOf(i.origin!.path).toLowerCase();
    const group = groups.get(key) ?? { origin: i.origin!, names: [] };
    group.names.push(i.displayName);
    groups.set(key, group);
  }
  return [...groups.values()].map(({ origin, names }) => {
    const dir = dirOf(origin.path);
    const inSystem = origin.pathScope === "system" || origin.pathScope === "both";
    const move = inSystem
      ? `从系统 PATH 里删掉 ${dir}（需要管理员权限）${origin.pathScope === "both" ? "，再在用户 PATH 里把它移到最后" : ""}`
      : `把 ${dir} 移到${origin.pathScope === "user" ? "用户 " : " "}PATH 的最后`;
    return `${names.join("、")}：卸载原来那份，或${move}`;
  });
}

/** Windows 自带的假程序挡在前面，而 kp apply 处理不了时：只能由用户关掉 */
function aliasSteps(items: AnyItem[]): string[] {
  const files = items.map((i) => (i.displayName === "python" ? "python.exe、python3.exe" : `${i.displayName}.exe`));
  return files.length > 0 ? [`按 Win 键搜索「应用执行别名」，关闭 ${files.join("、")}`] : [];
}

const blockedText = (item: AnyItem) => `已装好，但被 Windows 自带的假 ${item.displayName} 挡住了`;

/** 由 nvm 等管理、版本和清单不同的项目：不算不一致，只告知情况（用户自己知道怎么切换） */
function managedNotice(items: AnyItem[]): string[] {
  return items
    .filter((i) => i.managedMismatch)
    .map(
      (i) =>
        `⚠ ${i.displayName} 正在用 ${i.origin?.label} 的${versionInUse(i)}，清单的 ${wantedOf(i)} ${hasWanted(i) ? "没有生效" : "还没有装"}`,
    );
}

function allItems(report: CheckReport): AnyItem[] {
  return [
    ...report.runtimes.map((r) => ({ ...r, kind: "runtime" as const })),
    ...report.tools.map((t) => ({ ...t, kind: "tool" as const })),
  ];
}

/**
 * kp apply 结束时用：清单版本已装好并设为默认，但实际运行的是别处装的，再运行 kp apply 也解决不了。
 * 没有这种情况时返回 undefined。
 * 怎么处理放在 kp check 里，这里只说一句；被 Windows 自带的假程序挡住的除外：不处理就完全用不了。
 */
export function formatShadowedVersions(report: CheckReport): string | undefined {
  const items = allItems(report);
  const ready = items.filter(isReady);
  const shadowed = ready.filter(isShadowed);
  const blocked = ready.filter(isBlocked);
  const steps = aliasSteps(blocked);
  const lines = [
    ...shadowed.map((i) => `⚠ ${i.displayName} 正在用本机原来的${versionInUse(i)}，清单的 ${wantedOf(i)} 没有生效`),
    ...blocked.map((i) => `⚠ ${i.displayName} ${blockedText(i)}`),
    ...steps,
    ...managedNotice(items),
    ...(shadowed.length > 0 ? [`想用清单的 ${shadowed.map((i) => i.displayName).join("、")}，运行 kp check 查看处理方法。`] : []),
  ];
  return lines.length > 0 ? lines.join("\n") : undefined;
}

/** 装完后确认过、能用到清单版本的项目（用户自己用 nvm 等管理的不算） */
export function usableVersions(report: CheckReport): string[] {
  return allItems(report).filter((i) => i.ok && i.actualVersion && !i.managedMismatch).map((i) => `${i.displayName} ${i.actualVersion}`);
}

/** 确定没有生效的项目（清单里的名称）：用的是 nvm 等管理的、别处装的，或被 Windows 自带的假程序挡住。没能确认的不算，打开新终端可能就好了 */
export function inactiveNames(report: CheckReport): Set<string> {
  return new Set(allItems(report).filter((i) => i.managedMismatch || (isReady(i) && (isShadowed(i) || isBlocked(i)))).map((i) => i.name));
}

/** 全部确认过：除了确定没有生效的（已经另外提醒），其他都能用，不需要再让用户运行 kp check */
export function isConfirmed(report: CheckReport): boolean {
  const inactive = inactiveNames(report);
  return report.packages.every((p) => p.status !== "install") && allItems(report).every((i) => i.ok || inactive.has(i.name));
}

/** 清单里的名称 → 显示用的名称（如 npm:@salesforce/cli → sf） */
export function displayNames(report: CheckReport): Map<string, string> {
  return new Map(allItems(report).map((i) => [i.name, i.displayName]));
}

/** 已装好但没能确认的项目：运行超时，或还找不到命令 */
export function unconfirmedNames(report: CheckReport): string[] {
  return allItems(report)
    .filter((i) => i.failure === "timeout" || (i.failure === "not-found" && !i.storeAlias))
    .map((i) => i.displayName);
}

/** 仍被 Windows 自带的占位程序挡住、需要用户手动关闭的项目 */
export function blockedNames(report: CheckReport): string[] {
  return allItems(report).filter((i) => i.failure === "not-found" && i.storeAlias).map((i) => i.displayName);
}

function failureText(i: AnyItem): string {
  switch (i.failure) {
    case "mismatch":
      return `要求 ${wantedOf(i)}，现在用的是${inUseText(i)}`;
    case "missing-extra":
      return `缺少 ${(i as RuntimeCheckItem).missingExtraVersions.join("、")}`;
    case "not-found":
      return i.storeAlias && i.storeAlias !== "terminal" ? blockedText(i) : "已装好，但当前终端找不到";
    case "not-default":
      return `已装好 ${wantedOf(i)}，但没设为默认版本`;
    case "timeout":
      return `运行没有反应${i.origin ? `（${i.origin.path}）` : ""}`;
    default:
      return `未安装（要求 ${wantedOf(i)}）`;
  }
}

/** 重新运行 kp apply 能解决（或至少要先运行它）的项目 */
function needsApply(i: AnyItem): boolean {
  switch (i.failure) {
    case "mismatch":
      // 装好并设为默认了、却被别处的版本挡住时，运行 kp apply 没有用
      return !isShadowed(i) || !hasWanted(i) || i.miseDefaultUnset === true;
    case "not-found":
      return i.storeAlias === "apply";
    case "timeout":
      return false;
    default:
      return true;
  }
}

export interface CheckRow {
  name: string;
  wanted?: string;
  text: string;
  /** false：只需要知道，不算不一致 */
  failed: boolean;
}

export interface CheckDetails {
  source: string;
  warnings: string[];
  rows: CheckRow[];
  /** 本机没有选的，如「本机没有选：jq、zed」 */
  unselectedText?: string;
  /** 正常的数量，如「其余 2 项正常」 */
  okText?: string;
  /** 没有可检查的内容时的说明 */
  emptyText?: string;
  fixes: string[];
}

/** 清单要求的版本单独成一列时用，不重复写版本 */
function failureDetail(i: AnyItem): string {
  switch (i.failure) {
    case "mismatch":
      return `现在用的是${inUseText(i)}`;
    case "not-default":
      return "已装好，但没设为默认版本";
    case "missing":
    case undefined:
      return "未安装";
    default:
      return failureText(i);
  }
}

const MAX_UNSELECTED = 8;

/** 一行写完，太多时只写前几个 */
function unselectedText({ unselected = [] }: CheckReport): string | undefined {
  if (unselected.length === 0) return undefined;
  const more = unselected.length > MAX_UNSELECTED;
  return `本机没有选：${unselected.slice(0, MAX_UNSELECTED).map(appName).join("、")}${more ? ` 等 ${unselected.length} 项` : ""}`;
}

/** 软件设置和清单比较的结果；没有设置可比时没有 */
export type SettingsState = "same" | "differ";

/** 只说检查过的：没有比较设置时不能说都一致 */
function okText(report: CheckReport, others: boolean, settings: SettingsState | undefined): string | undefined {
  const count = countOk(report);
  if (count === 0) return !others && settings === "same" ? "设置和清单一致" : undefined;
  if (others) return `其余 ${count} 项正常`;
  return settings === "same" ? "软件、开发环境和设置都和清单一致" : `软件和开发环境都和清单一致（${count} 项）`;
}

/** 检查结果的各个部分，供终端画面分列显示 */
export function checkDetails(report: CheckReport, settings?: SettingsState): CheckDetails {
  const items = allItems(report);
  const missing = report.packages.filter((p) => p.status === "install");
  const failed = items.filter((i) => !i.ok);
  const rows: CheckRow[] = [
    ...missing.map((p) => ({ name: appName(p.id), text: "未安装", failed: true })),
    ...failed.map((i) => ({ name: i.displayName, wanted: wantedOf(i), text: failureDetail(i), failed: true })),
    ...items
      .filter((i) => i.managedMismatch)
      .map((i) => ({
        name: i.displayName,
        wanted: wantedOf(i),
        text: `${hasWanted(i) ? "没有生效" : "未安装"}，正在用 ${i.origin?.label} 的${versionInUse(i)}`,
        failed: false,
      })),
    ...items.filter((i) => i.ok && i.warning).map((i) => ({ name: i.displayName, wanted: i.actualVersion, text: "版本正确，但不是 kitport 装的", failed: false })),
  ];
  const fixes = fixSteps(report);
  // 全是没装的才说「安装」，其他情况还包括设默认版本等
  const onlyMissing = failed.every((i) => i.failure === "missing" || i.failure === undefined);
  const command = commandOf(report);
  const unselected = unselectedText(report);
  const others = rows.length > 0 || unselected !== undefined;
  const ok = okText(report, others, settings);
  return {
    source: report.sources.map(shortSource).join(" → "),
    warnings: report.warnings.length > 0 ? [...report.warnings, "以下结果可能不准确。"] : [],
    rows,
    unselectedText: unselected,
    okText: ok,
    emptyText: !ok && !others ? emptyText(report, settings) : undefined,
    fixes: fixes.length === 1 && fixes[0] === `运行 ${command}` ? [`运行 ${command} ${onlyMissing ? "安装" : "处理"}`] : fixes,
  };
}

function countOk(report: CheckReport): number {
  return (
    report.packages.filter((p) => p.status === "installed").length +
    allItems(report).filter((i) => i.ok && !i.warning && !i.managedMismatch).length
  );
}

const commandOf = (report: CheckReport) => report.fixCommand ?? "kp apply";

function emptyText(report: CheckReport, settings: SettingsState | undefined): string {
  if (report.packages.length === 0 && settings !== undefined) return "清单里只有软件设置。";
  return report.packages.length > 0 ? `清单里的内容都不适用于 ${platformLabel(report.platform)}。` : "清单是空的，没有需要检查的内容。";
}

/** 怎么修，按顺序：先安装，再处理 PATH */
function fixSteps(report: CheckReport): string[] {
  const command = commandOf(report);
  const failed = allItems(report).filter((i) => !i.ok);
  // 原因都是 PATH 还没更新，合成一条
  const unseen = failed.filter((i) => i.failure === "not-found" && (!i.storeAlias || i.storeAlias === "terminal"));
  const byApply = [...report.packages.filter((p) => p.status === "install").map((p) => appName(p.id)), ...failed.filter(needsApply).map((i) => i.displayName)];
  const others = [
    ...pathSteps(failed),
    ...aliasSteps(failed.filter((i) => i.storeAlias === "manual")),
    ...(unseen.length > 0 ? [`打开新终端再试 ${unseen.map((i) => i.displayName).join("、")}；还不行就运行 ${command}`] : []),
    ...failed
      .filter((i) => i.failure === "timeout")
      .map((i) => {
        const spec = (i.kind === "runtime" ? RUNTIME_PROBES : TOOL_PROBES)[i.name.toLowerCase()]!;
        return `在终端里运行 ${spec.command} ${spec.args.join(" ")}，看看卡在哪里`;
      }),
  ];
  return [...(byApply.length > 0 ? [`运行 ${command}${others.length > 0 ? `，处理 ${byApply.join("、")}` : ""}`] : []), ...others];
}

/**
 * 检查结果：✗ 不一致的和怎么修 → ⚠ 只需知道的 → ✓ 其余数量。
 * 原因写在每一项后面，修法里不重复；正常的只写数量。
 */
export function formatCheckReport(report: CheckReport, settings?: SettingsState): string {
  const items = allItems(report);
  const missingPkgs = report.packages.filter((p) => p.status === "install");
  const failed = items.filter((i) => !i.ok);

  const blocks: string[] = [`清单：${report.sources.map(shortSource).join(" → ")}`];
  if (report.warnings.length > 0) blocks.push([...report.warnings.map((w) => `⚠ ${w}`), "以下结果可能不准确。"].join("\n"));

  const rows: [string, string][] = [
    ...missingPkgs.map((p): [string, string] => [appName(p.id), "未安装"]),
    ...failed.map((i): [string, string] => [i.displayName, failureText(i)]),
  ];
  if (rows.length > 0) {
    blocks.push([`✗ ${rows.length} 项和清单不一致`, ...rows.map(([name, text]) => `• ${name}：${text}`)].join("\n"));

    const steps = fixSteps(report);
    blocks.push(steps.length === 1 ? `怎么修：${steps[0]}` : ["怎么修：", ...steps.map((t, n) => `${n + 1}. ${t}`)].join("\n"));
  }

  const notices = [
    ...managedNotice(items),
    ...items.filter((i) => i.ok && i.warning).map((i) => `⚠ ${i.displayName} ${i.actualVersion} 版本正确，但不是 kitport 装的`),
  ];
  if (notices.length > 0) blocks.push(notices.join("\n"));

  const unselected = unselectedText(report);
  if (unselected !== undefined) blocks.push(unselected);

  const others = rows.length + notices.length > 0 || unselected !== undefined;
  const ok = okText(report, others, settings);
  if (ok !== undefined) blocks.push(`✓ ${ok}`);
  else if (!others) blocks.push(emptyText(report, settings));
  return blocks.join("\n");
}
