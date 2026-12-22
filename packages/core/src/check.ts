// kp check 核心逻辑：检查软件是否已安装，以及运行环境/命令行工具「实际执行到的版本」是否与清单一致。
// 固定在用户主目录（sys.homeDir）下运行版本命令，避免项目目录的 .mise.toml 干扰全局检查。
import { defaultFixFor, planApply, versionMatches, type PackagePlanItem } from "./apply.ts";
import { pathContainsDir, placeholderFix, SYSTEM_ENV_KEY, WINDOWS_USER_ENV_KEY, type PlaceholderFix } from "./deps.ts";
import { lookupMiseEntries, platformLabel, shortSource, VERSION_MANAGER_PATTERNS, type ManagerPattern } from "./common.ts";
import type { ResolvedManifest } from "./manifest.ts";
import { scanMachine, type MachineState } from "./scan.ts";
import type { Platform, Sys } from "./sys.ts";

export type OriginKind = "mise" | "nvm" | "fnm" | "volta" | "pyenv" | "homebrew" | "windows-store" | "other";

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

const RUNTIME_PROBE_TIMEOUT_MS = 10000;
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
  /** 是否能运行命令检测实际执行版本；false 表示不认识的运行环境，仅回退查 mise */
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
function stripVendor(version: string): string {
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

async function probeCommand(sys: Sys, spec: CommandProbeSpec, timeoutMs: number): Promise<ProbeResult> {
  const run = () => sys.exec(spec.command, spec.args, { cwd: sys.homeDir, timeoutMs });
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

/** nvm、fnm、Volta、pyenv：用户自己选择的版本管理方式，kitport 只提醒，不建议卸载或调整 PATH */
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
  /** 没有时表示不认识这个命令，只查 mise 的记录 */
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
    if (missingExtraVersions.length > 0) return fail("missing-extra", `缺少并存版本：${missingExtraVersions.join(", ")}`);
    return { ...common, ok: true };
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
  if (!defaultOk && isVersionManager(origin)) return { ...common, ok: true, managedMismatch: true, origin, actualVersion };
  if (!defaultOk) {
    return fail("mismatch", `实际版本为 ${actualVersion}${originDescription(origin)}（清单要求 ${defaultWanted}）`, { origin, actualVersion });
  }
  if (missingExtraVersions.length > 0) {
    return fail("missing-extra", `默认版本一致（${actualVersion}），但缺少并存版本：${missingExtraVersions.join(", ")}`, { origin, actualVersion });
  }
  return { ...common, ok: true, origin, actualVersion, warning: notMiseWarning(origin) };
}

/** 检查本机实际环境是否与清单一致（只读，不改动电脑） */
export async function checkMachine(
  manifest: ResolvedManifest,
  sys: Sys,
  existingState?: MachineState,
): Promise<CheckReport> {
  const state = existingState ?? (await scanMachine(sys));
  const packages = planApply(manifest, state).packages;

  const [runtimes, tools] = await Promise.all([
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

  const foreignOrigins = [...runtimes, ...tools].flatMap((i) => (i.origin && i.origin.kind !== "mise" ? [i.origin] : []));
  await markPathScopes(sys, foreignOrigins);

  return {
    ok: packages.every((p) => p.status !== "install") && [...runtimes, ...tools].every((i) => i.ok),
    platform: state.platform,
    sources: manifest.sources,
    miseInstalled: state.miseInstalled,
    warnings: state.warnings,
    packages,
    runtimes,
    tools,
  };
}

/** 来源的简称，如「nvm 装的」「单独安装」；界面上不出现 mise，统一说 kitport */
function originShort(origin: ExecutableOrigin | undefined): string {
  if (!origin) return "";
  if (origin.kind === "mise") return "kitport 装的";
  if (origin.kind === "other") return "电脑上原来装的";
  return `${origin.label} 装的`;
}

/** 可执行文件所在目录（用于「把这个目录移到 PATH 后面」） */
function dirOf(path: string): string {
  return path.replace(/[\\/][^\\/]+$/, "");
}

/** Homebrew、Microsoft Store 这类来源：多个项目可以合成一条修复步骤 */
function isManager(origin: ExecutableOrigin | undefined): origin is ExecutableOrigin {
  return !!origin && origin.kind !== "mise" && origin.kind !== "other";
}

type AnyItem = (RuntimeCheckItem | ToolCheckItem) & { kind: "runtime" | "tool" };

function wantedOf(item: AnyItem): string {
  return item.kind === "runtime" ? (item as RuntimeCheckItem).wanted[0]! : (item as ToolCheckItem).wanted;
}

/** 本机原来就装了另一份、系统优先用它时：说明原因和两种处理方法 */
function pathFix(names: string, origin: ExecutableOrigin): string {
  const dir = dirOf(origin.path);
  const inSystem = origin.pathScope === "system" || origin.pathScope === "both";
  const keep = inSystem
    ? `从系统 PATH 里删掉 ${dir}（需要管理员权限）${origin.pathScope === "both" ? "，再在用户 PATH 里把它移到最后" : ""}`
    : `把 ${dir} 移到${origin.pathScope === "user" ? "用户 " : " "}PATH 的最后`;
  const windows = origin.pathScope ? "。按 Win 键搜索「环境变量」可以打开设置" : "";
  return [
    `这台电脑原来就装了另一份 ${names}（${origin.path}），系统会优先用它，清单里的版本不会生效。任选一种，然后打开新终端：`,
    "     · 不再需要原来那份：卸载它",
    `     · 两份都要保留：${keep}${windows}`,
  ].join("\n");
}

/** Windows 自带的占位程序挡在前面：开新终端、重新运行 kp apply 都没有用，只能关掉它 */
function storeAliasFix(items: AnyItem[]): string[] {
  const names = items.filter((i) => i.storeAlias).map((i) => i.displayName);
  if (names.length === 0) return [];
  const files = names.flatMap((n) => (n === "python" ? ["python.exe", "python3.exe"] : [`${n}.exe`])).join("、");
  return [
    [
      `Windows 自带一个假的 ${names.join("、")}（只会引导你去微软商店），系统会优先用它。关掉它，不需要管理员权限：`,
      "     · 按 Win 键搜索「应用执行别名」并打开（或：设置 → 应用 → 高级应用设置 → 应用执行别名）",
      `     · 关闭 ${files}，然后打开新终端`,
    ].join("\n"),
  ];
}

/** 其他来源的版本抢在 kitport 前面时的修复步骤：同一来源（如 Homebrew）的项目合成一步 */
function pathFixSteps(failed: AnyItem[], warned: AnyItem[], offset = 0): { steps: string[]; managerStep: Map<string, number> } {
  const steps: string[] = [];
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
    if (isManager(i.origin)) byManager.get(i.origin.kind)?.names.push(i.displayName);
  }
  for (const [kind, g] of byManager) {
    steps.push(pathFix(g.names.join("、"), g.origin));
    managerStep.set(kind, offset + steps.length);
  }
  for (const i of failed) {
    if (i.failure === "mismatch" && i.origin?.kind === "other") {
      steps.push(pathFix(i.displayName, i.origin));
    }
  }
  return { steps, managerStep };
}

/** 用户自己的版本管理器里切换到清单版本的命令；工具（如 sf）或不确定时不给 */
function switchCommands(kind: ManagerPattern["kind"], item: AnyItem, platform: Platform): string[] {
  const version = wantedOf(item);
  const name = item.name.toLowerCase();
  if (item.kind !== "runtime" || name !== (kind === "pyenv" ? "python" : "node")) return [];
  switch (kind) {
    case "nvm":
      return [`nvm install ${version}`, platform === "windows" ? `nvm use ${version}` : `nvm alias default ${version}`];
    case "fnm":
      return [`fnm install ${version}`, `fnm default ${version}`];
    case "volta":
      return [`volta install node@${version}`];
    case "pyenv":
      return [`pyenv install ${version}`, `pyenv global ${version}`];
  }
}

/** 由 nvm 等管理、版本和清单不同的项目：只提醒，不算不一致 */
function managedNotice(items: AnyItem[], platform: Platform): string[] {
  const lines: string[] = [];
  for (const { kind, label } of VERSION_MANAGER_PATTERNS) {
    const group = items.filter((i) => i.managedMismatch && i.origin?.kind === kind);
    if (group.length === 0) continue;
    if (lines.length > 0) lines.push("");
    lines.push(`⚠ 提醒：${group.length} 项由 ${label} 管理，版本和清单不同`, "");
    lines.push(...padRows(group.map((i): [string, string] => [i.displayName, `清单 ${wantedOf(i)}，实际 ${i.actualVersion}`])));
    lines.push("", `  kitport 不会改动 ${label}，你可以继续用现在的版本。`);
    const commands = group.flatMap((i) => switchCommands(kind, i, platform));
    if (commands.length > 0) lines.push(`  想和清单一致时，用 ${label} 切换：`, ...commands.map((c) => `    ${c}`));
  }
  return lines;
}

function allItems(report: CheckReport): AnyItem[] {
  return [
    ...report.runtimes.map((r) => ({ ...r, kind: "runtime" as const })),
    ...report.tools.map((t) => ({ ...t, kind: "tool" as const })),
  ];
}

function mismatchText(item: AnyItem): string {
  const from = originShort(item.origin);
  return `要求 ${wantedOf(item)}，现在用的是 ${item.actualVersion}${from ? `（${from}）` : ""}`;
}

/**
 * kp apply 结束时用：清单版本已装好并设为默认，但实际运行的是别处装的版本，再运行 kp apply 也解决不了。
 * 单独安装的给出调整 PATH 的步骤；nvm 等版本管理器只提醒。没有这种情况时返回 undefined。
 */
export function formatShadowedVersions(report: CheckReport): string | undefined {
  const shadowed = allItems(report).filter(
    (i) =>
      (i.failure === "mismatch" || (i.failure === "not-found" && i.storeAlias)) &&
      !i.miseDefaultUnset &&
      i.origin !== undefined &&
      i.origin.kind !== "mise" &&
      (i.kind === "runtime" ? (i as RuntimeCheckItem).miseHasDefault : (i as ToolCheckItem).miseHasWanted),
  );
  const notice = managedNotice(allItems(report), report.platform);
  if (shadowed.length === 0) return notice.length > 0 ? notice.join("\n") : undefined;
  const steps = [...pathFixSteps(shadowed, []).steps, ...storeAliasFix(shadowed)];
  return [
    `⚠ ${shadowed.length} 项已装好，但系统会优先用电脑上原来的：`,
    "",
    ...padRows(shadowed.map((i): [string, string] => [i.displayName, i.storeAlias ? "被 Windows 自带的占位程序挡住了" : mismatchText(i)])),
    "",
    "  kitport 不会改动原来的软件，需要你手动调整：",
    ...steps.map((step, n) => `  ${n + 1}. ${step}`),
    ...(notice.length > 0 ? ["", ...notice] : []),
  ].join("\n");
}

/** 装完后确认过、能用到清单版本的项目（用户自己用 nvm 等管理的不算） */
export function usableVersions(report: CheckReport): string[] {
  return allItems(report).filter((i) => i.ok && i.actualVersion && !i.managedMismatch).map((i) => `${i.displayName} ${i.actualVersion}`);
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

  const items = allItems(report);
  const missingPkgs = report.packages.filter((p) => p.status === "install");
  const failed = items.filter((i) => !i.ok);
  const warned = items.filter((i) => i.ok && i.warning);
  const okNames = [
    ...report.packages.filter((p) => p.status === "installed").map((p) => p.id),
    ...items.filter((i) => i.ok && !i.warning && !i.managedMismatch).map((i) => (i.probed ? i.displayName : `${i.displayName}（未检查实际版本）`)),
  ];
  const unsupported = report.packages.filter((p) => p.status === "unsupported").map((p) => p.id);

  // ---- 修复步骤：相同原因合成一步 ----
  const steps: string[] = [];
  /** 运行一次 kp apply 就能解决的，合成一步 */
  const applyTasks: string[] = [];

  // kitport 里已有清单版本，但当前生效的是 kitport 装的其他版本（或无法确定来源）
  const toSwitch = failed
    .filter((i) => {
      if (i.failure !== "mismatch") return false;
      if (i.origin && i.origin.kind !== "mise") return false;
      return i.kind === "runtime" ? (i as RuntimeCheckItem).miseHasDefault : (i as ToolCheckItem).miseHasWanted;
    })
    .map((i) => `${i.displayName} ${wantedOf(i)}`);
  if (toSwitch.length > 0) {
    applyTasks.push(`切换默认版本到 ${toSwitch.join("、")}`);
  }

  // kitport 已装好清单版本，但还没设为默认：就算调好 PATH，kitport 的版本也不会生效
  const toSetDefault = [...failed, ...warned]
    .filter((i) => i.miseDefaultUnset && !toSwitch.includes(`${i.displayName} ${wantedOf(i)}`))
    .map((i) => `${i.displayName} ${wantedOf(i)}`);
  if (toSetDefault.length > 0) {
    applyTasks.push(`把 ${toSetDefault.join("、")} 设为默认版本（kitport 已装好，但还没设为默认）`);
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
  const blocked = failed.filter((i) => i.failure === "not-found" && i.storeAlias === "apply").map((i) => i.displayName);
  if (blocked.length > 0) applyTasks.push(`让 ${blocked.join("、")} 命令使用 kitport 安装的版本`);
  if (toInstall.length > 0) applyTasks.push(`补装 ${toInstall.join("、")}`);
  if (applyTasks.length === 1) steps.push(`运行 kp apply ${ref} ${applyTasks[0]}。`);
  else if (applyTasks.length > 1) {
    steps.push([`运行 kp apply ${ref}，会一次完成：`, ...applyTasks.map((t) => `     · ${t}`)].join("\n"));
  }

  // 先安装再调整 PATH；managerStep：来源（如 Homebrew）对应的步骤序号，⚠ 里同一来源的项目会注明「上面第 N 步会一起解决」
  const { steps: pathSteps, managerStep } = pathFixSteps(failed, warned, steps.length);
  steps.push(...pathSteps, ...storeAliasFix(failed.filter((i) => i.storeAlias === "manual")));

  const notFound = failed.filter((i) => i.failure === "not-found" && (!i.storeAlias || i.storeAlias === "terminal")).map((i) => i.displayName);
  if (notFound.length > 0) {
    steps.push(`kitport 已装好 ${notFound.join("、")}，但当前终端找不到。请打开新终端再试；还不行就运行 kp apply ${ref}。`);
  }

  const timedOut = failed.filter((i) => i.failure === "timeout");
  if (timedOut.length > 0) {
    const commands = timedOut.map((i) => {
      const spec = (i.kind === "runtime" ? RUNTIME_PROBES : TOOL_PROBES)[i.name.toLowerCase()]!;
      return `     · ${spec.command} ${spec.args.join(" ")}${i.origin ? `（实际运行的是 ${i.origin.path}）` : ""}`;
    });
    steps.push(["下面的命令试了两次都没有结果，请在终端里直接运行，看看卡在哪里：", ...commands].join("\n"));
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
          case "mismatch":
            return [i.displayName, mismatchText(i)];
          case "missing-extra": {
            const r = i as RuntimeCheckItem;
            return [i.displayName, `缺少 ${r.missingExtraVersions.join("、")}（${wanted} 正常）`];
          }
          case "not-found":
            return [i.displayName, i.storeAlias && i.storeAlias !== "terminal" ? "已装好，但被 Windows 自带的占位程序挡住了" : "当前终端找不到"];
          case "not-default":
            return [i.displayName, `已装好 ${wanted}，但没设为默认版本`];
          case "timeout":
            return [i.displayName, `检查超时（${i.reason ?? ""}）`];
          default:
            return [i.displayName, `未安装（要求 ${wanted}）`];
        }
      }),
    ];
    lines.push(...padRows(rows));
    if (steps.length > 0) {
      lines.push("");
      lines.push("  怎么修：");
      steps.forEach((step, n) => lines.push(`  ${n + 1}. ${step}`));
    }
  }

  // ---- ⚠ 可留意 ----
  const managed = managedNotice(items, report.platform);
  if (managed.length > 0) lines.push("", ...managed);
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
  if (failCount === 0 && warned.length === 0 && managed.length === 0 && okNames.length === 0 && unsupported.length === 0) {
    lines.push("");
    lines.push("清单为空，没有需要检查的内容。");
  }

  return lines.join("\n");
}
