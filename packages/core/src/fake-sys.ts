// 测试用内存版 Sys 实现：不访问真实文件系统、注册表、子进程和网络。
// 后续测试 GitHub 连通性、kp apply --dry-run、kp check 等逻辑时直接注入使用。
import type {
  ExecOptions,
  ExecResult,
  HttpOptions,
  HttpResponse,
  Platform,
  RegistryValue,
  Sys,
  UserEnvKind,
  UserEnvValue,
} from "./sys.ts";
import { assertWritableKey } from "./sys.ts";

export type CommandHandler = (command: string, args: string[], options: ExecOptions) => ExecResult | Promise<ExecResult>;
export type HttpHandler = (url: string, options: HttpOptions) => HttpResponse | Promise<HttpResponse>;

export interface FakeSysOptions {
  platform?: Platform;
  homeDir?: string;
  tempDir?: string;
  env?: Record<string, string>;
  files?: Record<string, string>;
  /** 哪些路径是链接 */
  links?: string[];
  /** 键格式：`${keyPath}\\${valueName}`，大小写不敏感 */
  registry?: Record<string, RegistryValue>;
  /** HKCU\Environment 下各变量的注册表类型（值放在 registry 里），未指定时为 ExpandString */
  userEnvKinds?: Record<string, UserEnvKind>;
  /** refreshPath 被调用时执行（测试用：模拟刷新后刚装的命令能找到了） */
  onRefreshPath?: () => void;
  /**
   * 预设命令响应：
   * - 传对象时，按 `${command} ${args.join(" ")}`.trim() 精确匹配
   * - 传函数时，由调用方自定义匹配逻辑
   */
  commands?: Record<string, Partial<ExecResult>> | CommandHandler;
  /**
   * 预设 HTTP 响应：
   * - 传对象时，按 URL 精确匹配
   * - 传函数时，由调用方自定义匹配逻辑
   */
  http?: Record<string, HttpResponse> | HttpHandler;
}

export interface ExecCall {
  command: string;
  args: string[];
  options: ExecOptions;
}

export interface HttpCall {
  url: string;
  options: HttpOptions;
}

export interface FakeSys extends Sys {
  readonly files: Map<string, string>;
  /** writeUserEnv 的调用记录 */
  readonly userEnvWrites: { name: string; value: string; kind: UserEnvKind }[];
  /** removeUserEnv 的调用记录（变量名） */
  readonly userEnvRemovals: string[];
  /** refreshPath 被调用的次数 */
  readonly pathRefreshes: number;
  readonly execCalls: ExecCall[];
  readonly httpCalls: HttpCall[];
}

function normalizePath(p: string): string {
  return p.replace(/\\/g, "/").replace(/\/+/g, "/").replace(/\/$/, "");
}

function registryKey(keyPath: string, valueName: string): string {
  return `${keyPath}\\${valueName}`.toLowerCase();
}

export function createFakeSys(options: FakeSysOptions = {}): FakeSys {
  const platform: Platform = options.platform ?? "windows";
  const homeDir = options.homeDir ?? (platform === "windows" ? "C:\\Users\\test" : "/Users/test");
  const tempDir = options.tempDir ?? (platform === "windows" ? "C:\\Temp" : "/tmp");
  const envMap = new Map<string, string>(Object.entries(options.env ?? {}));
  const files = new Map<string, string>();
  for (const [k, v] of Object.entries(options.files ?? {})) {
    files.set(normalizePath(k), v);
  }
  const registry = new Map<string, RegistryValue>();
  for (const [k, v] of Object.entries(options.registry ?? {})) {
    registry.set(k.toLowerCase(), v);
  }

  const execCalls: ExecCall[] = [];
  const httpCalls: HttpCall[] = [];

  const env = (name: string): string | undefined => {
    if (platform !== "windows") return envMap.get(name);
    const direct = envMap.get(name);
    if (direct !== undefined) return direct;
    const lower = name.toLowerCase();
    for (const [k, v] of envMap) {
      if (k.toLowerCase() === lower) return v;
    }
    return undefined;
  };

  const setEnv = (name: string, value: string | undefined): void => {
    for (const key of [...envMap.keys()]) {
      if (platform === "windows" ? key.toLowerCase() === name.toLowerCase() : key === name) envMap.delete(key);
    }
    if (value !== undefined) envMap.set(name, value);
  };

  const exec = async (command: string, args: string[] = [], execOpts: ExecOptions = {}): Promise<ExecResult> => {
    execCalls.push({ command, args: [...args], options: execOpts });
    if (typeof options.commands === "function") {
      return await options.commands(command, args, execOpts);
    }
    const key = args.length > 0 ? `${command} ${args.join(" ")}` : command;
    const preset = options.commands?.[key];
    if (!preset) {
      return { exitCode: -1, stdout: "", stderr: `command not found: ${command}`, notFound: true };
    }
    return {
      exitCode: preset.exitCode ?? 0,
      stdout: preset.stdout ?? "",
      stderr: preset.stderr ?? "",
      timedOut: preset.timedOut,
      notFound: preset.notFound,
    };
  };

  const readFile = async (path: string): Promise<string> => {
    const content = files.get(normalizePath(path));
    if (content === undefined) {
      const err = new Error(`ENOENT: no such file: ${path}`) as NodeJS.ErrnoException;
      err.code = "ENOENT";
      throw err;
    }
    return content;
  };

  const writeFile = async (path: string, content: string): Promise<void> => {
    files.set(normalizePath(path), content);
  };

  const removeFile = async (path: string): Promise<void> => {
    files.delete(normalizePath(path));
  };

  const removeDir = async (path: string): Promise<void> => {
    const target = normalizePath(path);
    for (const key of [...files.keys()]) if (key === target || key.startsWith(`${target}/`)) files.delete(key);
  };

  const renameFile = async (from: string, to: string): Promise<void> => {
    const key = normalizePath(from);
    const content = files.get(key);
    if (content === undefined) throw new Error(`ENOENT: ${from}`);
    files.delete(key);
    files.set(normalizePath(to), content);
  };

  const exists = async (path: string): Promise<boolean> => {
    const target = normalizePath(path);
    if (files.has(target)) return true;
    const prefix = `${target}/`;
    for (const key of files.keys()) {
      if (key.startsWith(prefix)) return true;
    }
    return false;
  };

  const readDir = async (path: string): Promise<string[]> => {
    const prefix = `${normalizePath(path)}/`;
    const entries = new Set<string>();
    for (const key of files.keys()) {
      if (!key.startsWith(prefix)) continue;
      const rest = key.slice(prefix.length);
      const first = rest.split("/")[0];
      if (first) entries.add(first);
    }
    if (entries.size === 0) {
      const err = new Error(`ENOENT: no such directory: ${path}`) as NodeJS.ErrnoException;
      err.code = "ENOENT";
      throw err;
    }
    return [...entries].sort();
  };

  const userEnvKinds = new Map<string, UserEnvKind>(
    Object.entries(options.userEnvKinds ?? {}).map(([k, v]) => [k.toLowerCase(), v]),
  );
  const userEnvWrites: { name: string; value: string; kind: UserEnvKind }[] = [];
  const userEnvRemovals: string[] = [];
  let pathRefreshes = 0;

  const readUserEnv = async (name: string): Promise<UserEnvValue> => {
    if (platform !== "windows") return { value: "" };
    const v = registry.get(registryKey("HKCU\\Environment", name));
    if (v === undefined) return { value: "" };
    return { value: String(v), kind: userEnvKinds.get(name.toLowerCase()) ?? "ExpandString" };
  };

  const writeUserEnv = async (name: string, value: string, kind: UserEnvKind): Promise<void> => {
    if (platform !== "windows") throw new Error("只有 Windows 有用户环境变量注册表");
    userEnvWrites.push({ name, value, kind });
    registry.set(registryKey("HKCU\\Environment", name), value);
    userEnvKinds.set(name.toLowerCase(), kind);
  };

  const removeUserEnv = async (name: string): Promise<void> => {
    if (platform !== "windows") throw new Error("只有 Windows 有用户环境变量注册表");
    userEnvRemovals.push(name);
    registry.delete(registryKey("HKCU\\Environment", name));
    userEnvKinds.delete(name.toLowerCase());
  };

  const readRegistryValue = async (keyPath: string, valueName: string): Promise<RegistryValue | undefined> => {
    if (platform !== "windows") return undefined;
    return registry.get(registryKey(keyPath, valueName));
  };

  const writeRegistryDword = async (keyPath: string, valueName: string, value: number | undefined): Promise<void> => {
    if (platform !== "windows") throw new Error("只有 Windows 有注册表");
    assertWritableKey(keyPath);
    if (value === undefined) registry.delete(registryKey(keyPath, valueName));
    else registry.set(registryKey(keyPath, valueName), value);
  };

  const httpRequest = async (url: string, httpOpts: HttpOptions = {}): Promise<HttpResponse> => {
    httpCalls.push({ url, options: httpOpts });
    if (typeof options.http === "function") {
      return await options.http(url, httpOpts);
    }
    const preset = options.http?.[url];
    if (!preset) {
      return { ok: false, error: `unmocked url: ${url}`, errorKind: "network" };
    }
    return preset;
  };

  return {
    platform,
    homeDir,
    tempDir,
    files,
    execCalls,
    httpCalls,
    env,
    setEnv,
    exec,
    execInteractive: async (command, args = [], opts = {}) => {
      const res = await exec(command, args, opts);
      return res.exitCode;
    },
    readFile,
    writeFile,
    removeFile,
    removeDir,
    // 模拟里进程马上就算退出了
    removeAfterExit: (path) => void files.delete(normalizePath(path)),
    renameFile,
    exists,
    readDir,
    isLink: async (path) => (options.links ?? []).some((l) => normalizePath(l) === normalizePath(path)),
    readRegistryValue,
    writeRegistryDword,
    readUserEnv,
    writeUserEnv,
    removeUserEnv,
    userEnvWrites,
    userEnvRemovals,
    get pathRefreshes() {
      return pathRefreshes;
    },
    refreshPath: async () => {
      pathRefreshes++;
      options.onRefreshPath?.();
    },
    httpRequest,
  };
}
