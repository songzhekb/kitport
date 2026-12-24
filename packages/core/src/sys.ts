// 系统操作封装层：把运行命令、读写文件、读 Windows 注册表、发 HTTP 请求集中在一层。
// 核心逻辑只通过 Sys 接口访问系统：
//   - 运行时用 createRealSys()（Bun / Node 专有 API 只出现在本文件，方便以后换成 Go）
//   - 测试时用 createFakeSys()，无需真实软件或网络即可测试
import { existsSync } from "node:fs";
import { access, lstat, mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname } from "node:path";

export type Platform = "windows" | "macos" | "linux";

export interface ExecOptions {
  cwd?: string;
  env?: Record<string, string>;
  timeoutMs?: number;
  stdin?: string;
  /** 每收到一段输出就调用（原始内容，含控制码），用于显示进度 */
  onOutput?: (chunk: string) => void;
  /** 在伪终端里运行（仅 Windows 生效）：winget 只有在终端里才报告下载进度。标准输出和错误会合在 stdout 里 */
  pty?: boolean;
}

export interface ExecResult {
  /** 进程退出码；命令不存在或超时时为 -1。Windows 上 Bun 只保留低 8 位（winget 的 0x8A15002B 会变成 0x2B） */
  exitCode: number;
  stdout: string;
  stderr: string;
  timedOut?: boolean;
  notFound?: boolean;
}

export interface HttpOptions {
  method?: "GET" | "HEAD";
  headers?: Record<string, string>;
  timeoutMs?: number;
  /** 代理地址（如 http://127.0.0.1:7890），未指定时由运行时按环境变量决定 */
  proxy?: string;
}

export type HttpErrorKind = "timeout" | "tls" | "network";

export interface HttpResponse {
  /** 是否成功收到 HTTP 响应（哪怕状态码是 404/500，网络层面也是通的） */
  ok: boolean;
  status?: number;
  body?: string;
  error?: string;
  errorKind?: HttpErrorKind;
}

export type RegistryValue = string | number;

/** 用户环境变量在注册表里的类型：ExpandString 里的 %变量% 会在使用时展开，String 不会 */
export type UserEnvKind = "String" | "ExpandString";

export interface UserEnvValue {
  /** 原始文字（不展开 %变量%）；变量不存在时为空字符串 */
  value: string;
  /** 变量不存在时为 undefined */
  kind?: UserEnvKind;
}

// 读写 HKCU\Environment 用的 PowerShell 脚本。名称、值、类型都通过环境变量传入，避免转义问题；
// 输出固定为 UTF-8（Windows PowerShell 默认按系统代码页输出，日文系统上非 ASCII 路径会乱码）。
// KITPORT_REG_SUBKEY 固定传 Environment，只为测试时能对临时键运行同一段脚本。
export const READ_USER_ENV_PS = [
  "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8",
  "$k = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey($env:KITPORT_REG_SUBKEY)",
  "$name = $env:KITPORT_ENV_NAME",
  "if ($k -and ($k.GetValueNames() -contains $name)) {",
  "  $v = $k.GetValue($name, '', [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)",
  "  @{ value = [string]$v; kind = $k.GetValueKind($name).ToString() } | ConvertTo-Json -Compress",
  "} else { @{ value = ''; kind = $null } | ConvertTo-Json -Compress }",
].join("; ").replace("{;", "{").replace("; }", " }");

// 读取系统级 + 用户级 PATH（已展开 %变量%），用于刷新当前进程的 PATH
export const READ_FULL_PATH_PS = [
  "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8",
  "@{ machine = [Environment]::GetEnvironmentVariable('Path', 'Machine'); user = [Environment]::GetEnvironmentVariable('Path', 'User') } | ConvertTo-Json -Compress",
].join("; ");

/** 合并 PATH：新读到的条目在前，原来进程里有、但新 PATH 里没有的条目（如启动终端时临时加的）保留在后面 */
export function mergePathEntries(fresh: string[], current: string[], sep: string): string {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const p of [...fresh, ...current]) {
    const t = p.trim();
    const key = t.replace(/[\\/]+$/, "").toLowerCase();
    if (!t || seen.has(key)) continue;
    seen.add(key);
    out.push(t);
  }
  return out.join(sep);
}

export const WRITE_USER_ENV_PS = [
  "$ErrorActionPreference = 'Stop'",
  "$kind = [Microsoft.Win32.RegistryValueKind]::$env:KITPORT_ENV_KIND",
  "if ($kind -ne 'String' -and $kind -ne 'ExpandString') { throw 'unsupported kind' }",
  "$k = [Microsoft.Win32.Registry]::CurrentUser.CreateSubKey($env:KITPORT_REG_SUBKEY)",
  "$k.SetValue($env:KITPORT_ENV_NAME, $env:KITPORT_ENV_VALUE, $kind)",
  "$k.Close()",
  // 通知系统环境变量已变（WM_SETTINGCHANGE），新打开的终端才能拿到新值。
  // SetEnvironmentVariable 每次都会广播；删除一个不存在的变量没有其他副作用
  "if ($env:KITPORT_REG_SUBKEY -eq 'Environment') { [Environment]::SetEnvironmentVariable('KITPORT_SETTINGCHANGE', $null, 'User') }",
].join("; ");

export const REMOVE_USER_ENV_PS = [
  "$ErrorActionPreference = 'Stop'",
  "$k = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey($env:KITPORT_REG_SUBKEY, $true)",
  // 第二个参数 $false：变量不存在时不报错
  "if ($k) { $k.DeleteValue($env:KITPORT_ENV_NAME, $false); $k.Close() }",
  "if ($env:KITPORT_REG_SUBKEY -eq 'Environment') { [Environment]::SetEnvironmentVariable('KITPORT_SETTINGCHANGE', $null, 'User') }",
].join("; ");

/** 命令退出后，等待输出管道关闭的最长时间 */
const PIPE_DRAIN_MS = 2000;

export interface Sys {
  readonly platform: Platform;
  readonly homeDir: string;
  readonly tempDir: string;
  /** 读取环境变量（Windows 上不区分大小写） */
  env(name: string): string | undefined;
  /** 只改当前进程的环境变量（undefined 为删除），之后 env() 和 exec 启动的程序都能看到；Windows 上不区分大小写 */
  setEnv(name: string, value: string | undefined): void;
  /** 运行外部命令；命令不存在或超时不会抛异常，而是通过结果字段标明 */
  exec(command: string, args?: string[], options?: ExecOptions): Promise<ExecResult>;
  /** 在当前终端里运行命令，用户可以直接操作（如 gh auth login）；返回退出码，命令不存在时为 -1 */
  execInteractive(command: string, args?: string[], options?: Pick<ExecOptions, "cwd" | "env">): Promise<number>;
  readFile(path: string): Promise<string>;
  /** 写入文本文件，父目录不存在时自动创建 */
  writeFile(path: string, content: string): Promise<void>;
  /** 删除文件；文件不存在时不报错 */
  removeFile(path: string): Promise<void>;
  /** 删除文件夹和里面的全部内容；不存在时不报错。只用于 kp 自己建的 */
  removeDir(path: string): Promise<void>;
  /** 这个进程退出后再删除文件（正在运行的程序不能删自己）；删不掉不报错 */
  removeAfterExit(path: string): void;
  /** 改名（目标已存在时覆盖），用于「先写临时文件再替换」 */
  renameFile(from: string, to: string): Promise<void>;
  exists(path: string): Promise<boolean>;
  readDir(path: string): Promise<string[]>;
  /** 是不是链接（含 Windows 的目录联接）；路径不存在时返回 false */
  isLink(path: string): Promise<boolean>;
  /** 读取 Windows 注册表单个键值；键/值不存在或非 Windows 时返回 undefined */
  readRegistryValue(keyPath: string, valueName: string): Promise<RegistryValue | undefined>;
  /** 写入当前用户的一个数字（REG_DWORD），value 为 undefined 时删除；只能写 HKCU\\Software 下面，失败时抛异常 */
  writeRegistryDword(keyPath: string, valueName: string, value: number | undefined): Promise<void>;
  /** 读取 Windows 用户环境变量的原始文字和注册表类型（非 Windows 时返回空） */
  readUserEnv(name: string): Promise<UserEnvValue>;
  /** 写入 Windows 用户环境变量并保留指定类型，写完通知系统；失败时抛异常 */
  writeUserEnv(name: string, value: string, kind: UserEnvKind): Promise<void>;
  /** 删除 Windows 用户环境变量，删完通知系统；变量不存在时不报错，失败时抛异常 */
  removeUserEnv(name: string): Promise<void>;
  /**
   * 重新读取系统和用户的 PATH，更新到当前进程（之后 exec 的命令能找到刚装好的程序）。
   * winget 装完软件会改注册表里的 PATH，但正在运行的进程不会自动更新。非 Windows 上不做任何事
   */
  refreshPath(): Promise<void>;
  /** 发送 HTTP/HTTPS 请求；超时或网络错误不会抛异常，而是返回 ok: false */
  httpRequest(url: string, options?: HttpOptions): Promise<HttpResponse>;
}

export function detectPlatform(raw: string = process.platform): Platform {
  if (raw === "win32") return "windows";
  if (raw === "darwin") return "macos";
  return "linux";
}

/** 只允许改当前用户的软件设置，不能写开机启动等系统位置 */
export function assertWritableKey(keyPath: string): void {
  if (!/^HKCU\\Software\\[^\\]/i.test(keyPath) || /^HKCU\\Software\\(?:Microsoft|Classes|Policies)(?:\\|$)/i.test(keyPath)) throw new Error("不能写这个注册表位置");
}

/**
 * 解析 `reg query <keyPath> /v <valueName>` 的标准输出。
 * 示例行：
 *   ProxyEnable    REG_DWORD    0x1
 *   ProxyServer    REG_SZ       http://127.0.0.1:7890
 */
export function parseRegQueryOutput(stdout: string, valueName: string): RegistryValue | undefined {
  const target = valueName.toLowerCase();
  for (const rawLine of stdout.split(/\r?\n/)) {
    // reg 的输出固定用 4 个空格分隔列；值名本身可以含空格（如 "Local AppData"），所以不能按任意空白拆分
    const cols = rawLine.replace(/^ {4}/, "").split("    ");
    if (cols.length < 2) continue;
    const name = cols[0]!;
    const type = cols[1]!;
    if (!/^REG_[A-Z_]+$/.test(type)) continue;
    if (name.toLowerCase() !== target) continue;
    const value = cols.slice(2).join("    ").trim();
    if (type === "REG_DWORD" || type === "REG_QWORD") {
      const parsed = value.startsWith("0x") || value.startsWith("0X")
        ? Number.parseInt(value.slice(2), 16)
        : Number.parseInt(value, 10);
      return Number.isNaN(parsed) ? undefined : parsed;
    }
    return value;
  }
  return undefined;
}

/** 判断 fetch 抛出的错误属于超时、TLS 证书问题还是普通网络错误 */
export function classifyHttpError(err: unknown): { kind: HttpErrorKind; message: string } {
  if (err instanceof Error) {
    const withCode = err as Error & { code?: unknown; cause?: unknown };
    const cause = withCode.cause as (Error & { code?: unknown }) | undefined;
    const code = typeof withCode.code === "string"
      ? withCode.code
      : typeof cause?.code === "string"
        ? cause.code
        : "";
    const msg = err.message || err.name;

    if (
      err.name === "TimeoutError" ||
      err.name === "AbortError" ||
      code === "ETIMEDOUT" ||
      code === "ABORT_ERR" ||
      /timed?\s*out/i.test(msg)
    ) {
      return { kind: "timeout", message: msg };
    }
    if (
      /CERT|TLS|SSL|SELF_SIGNED|UNABLE_TO_VERIFY|HOSTNAME_MISMATCH/i.test(code) ||
      /cert|tls|ssl|self[- ]signed|unable to verify|untrusted/i.test(msg)
    ) {
      return { kind: "tls", message: code ? `${msg} (${code})` : msg };
    }
    return { kind: "network", message: code ? `${msg} (${code})` : msg };
  }
  return { kind: "network", message: String(err) };
}

export function createRealSys(): Sys {
  const platform = detectPlatform();
  const home = homedir();
  const temp = tmpdir();

  const env = (name: string): string | undefined => {
    if (platform !== "windows") return process.env[name];
    const direct = process.env[name];
    if (direct !== undefined) return direct;
    const lower = name.toLowerCase();
    for (const [k, v] of Object.entries(process.env)) {
      if (k.toLowerCase() === lower) return v;
    }
    return undefined;
  };

  const setEnv = (name: string, value: string | undefined): void => {
    // 先删掉大小写不同的同名变量，避免留下两份
    for (const key of Object.keys(process.env)) {
      if (platform === "windows" ? key.toLowerCase() === name.toLowerCase() : key === name) delete process.env[key];
    }
    if (value !== undefined) process.env[name] = value;
  };

  const exec = async (command: string, args: string[] = [], options: ExecOptions = {}): Promise<ExecResult> => {
    let proc: ReturnType<typeof Bun.spawn>;
    const usePty = options.pty === true && platform === "windows";
    const ptyOut = { text: "" };
    const ptyDecoder = new TextDecoder();
    // 列数设大，避免长行被折断；Bun 的类型定义还没有 terminal
    const terminal = {
      cols: 400,
      rows: 50,
      data: (_: unknown, bytes: Uint8Array) => {
        const chunk = ptyDecoder.decode(bytes, { stream: true });
        ptyOut.text += chunk;
        options.onOutput?.(chunk);
      },
    };
    try {
      proc = Bun.spawn([command, ...args], {
        cwd: options.cwd,
        // 必须显式传 process.env：不传时 Bun 按进程启动时的 PATH 找命令，refreshPath 之后仍找不到刚装好的程序（Bun 1.5.0 实测）
        env: { ...process.env, ...options.env },
        ...(usePty
          ? ({ terminal } as object)
          : {
              stdin: options.stdin !== undefined ? new TextEncoder().encode(options.stdin) : "ignore",
              stdout: "pipe",
              stderr: "pipe",
            }),
        // POSIX：让子进程自成一个进程组，超时时能连同它启动的子进程一起结束（Windows 用 taskkill /T，不需要）
        detached: platform !== "windows",
      });
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      const message = err instanceof Error ? err.message : String(err);
      if (code === "ENOENT" || /not found|ENOENT/i.test(message)) {
        return { exitCode: -1, stdout: "", stderr: message, notFound: true };
      }
      return { exitCode: -1, stdout: "", stderr: message };
    }

    // 边读边存：超时时直接返回已读到的部分，不等管道关闭
    // （子进程启动的孙进程可能还占着管道，比如 .cmd shim 启动的 node、winget 启动的安装程序）
    const collect = (stream: unknown, sink: { text: string }): Promise<void> => {
      if (!stream) return Promise.resolve();
      return (async () => {
        const decoder = new TextDecoder();
        for await (const bytes of stream as AsyncIterable<Uint8Array>) {
          const chunk = decoder.decode(bytes, { stream: true });
          sink.text += chunk;
          options.onOutput?.(chunk);
        }
        sink.text += decoder.decode();
      })().catch(() => {});
    };
    const out = usePty ? ptyOut : { text: "" };
    const err = { text: "" };
    // 伪终端没有「读完」的通知，退出后稍等一下最后的输出
    const drained: Promise<unknown> = usePty
      ? proc.exited.then(() => Bun.sleep(200))
      : Promise.all([collect(proc.stdout, out), collect(proc.stderr, err)]);
    // 命令退出后最多再等一会儿读完剩余输出：安装程序装完可能会启动软件，软件一直占着管道，不能等到它退出
    const finished = proc.exited.then(async (exitCode) => {
      let grace: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([drained, new Promise((resolve) => (grace = setTimeout(resolve, PIPE_DRAIN_MS)))]);
      clearTimeout(grace);
      return exitCode;
    });

    if (options.timeoutMs === undefined || options.timeoutMs <= 0) {
      const exitCode = await finished;
      return { exitCode, stdout: out.text, stderr: err.text };
    }

    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<"timeout">((resolve) => {
      timer = setTimeout(() => resolve("timeout"), options.timeoutMs);
    });
    try {
      const result = await Promise.race([finished, timeout]);
      if (result !== "timeout") return { exitCode: result, stdout: out.text, stderr: err.text };
      await killTree(proc.pid);
      return { exitCode: -1, stdout: out.text, stderr: err.text, timedOut: true };
    } finally {
      clearTimeout(timer);
    }
  };

  /** 结束进程及其启动的所有子进程；Windows 上 proc.kill() 只结束直接启动的那一个 */
  const killTree = async (pid: number): Promise<void> => {
    try {
      if (platform === "windows") {
        const killer = Bun.spawn(["taskkill", "/T", "/F", "/PID", String(pid)], { stdout: "ignore", stderr: "ignore" });
        await Promise.race([killer.exited, Bun.sleep(3000)]);
      } else {
        process.kill(-pid, "SIGKILL"); // 负数 pid：结束整个进程组
      }
    } catch {
      // 进程可能已经退出
    }
  };

  const readRegistryValue = async (keyPath: string, valueName: string): Promise<RegistryValue | undefined> => {
    if (platform !== "windows") return undefined;
    const res = await exec("reg", ["query", keyPath, "/v", valueName], { timeoutMs: 5000 });
    if (res.exitCode !== 0) return undefined;
    return parseRegQueryOutput(res.stdout, valueName);
  };

  const writeRegistryDword = async (keyPath: string, valueName: string, value: number | undefined): Promise<void> => {
    if (platform !== "windows") throw new Error("只有 Windows 有注册表");
    assertWritableKey(keyPath);
    if (value === undefined && (await readRegistryValue(keyPath, valueName)) === undefined) return;
    const args = value === undefined ? ["delete", keyPath, "/v", valueName, "/f"] : ["add", keyPath, "/v", valueName, "/t", "REG_DWORD", "/d", String(value), "/f"];
    const res = await exec("reg", args, { timeoutMs: 5000 });
    if (res.exitCode !== 0) throw new Error("写入注册表失败");
  };

  const httpRequest = async (url: string, options: HttpOptions = {}): Promise<HttpResponse> => {
    const method = options.method ?? "GET";
    const timeoutMs = options.timeoutMs ?? 5000;
    const init: RequestInit & { proxy?: string } = {
      method,
      headers: options.headers,
      signal: AbortSignal.timeout(timeoutMs),
    };
    if (options.proxy) init.proxy = options.proxy;

    try {
      const res = await fetch(url, init);
      const body = method === "HEAD" ? "" : await res.text();
      return { ok: true, status: res.status, body };
    } catch (err) {
      const { kind, message } = classifyHttpError(err);
      return { ok: false, error: message, errorKind: kind };
    }
  };

  return {
    platform,
    homeDir: home,
    tempDir: temp,
    env,
    setEnv,
    exec,
    execInteractive: async (command, args = [], options = {}) => {
      try {
        const proc = Bun.spawn([command, ...args], {
          cwd: options.cwd,
          env: { ...process.env, ...options.env },
          stdin: "inherit",
          stdout: "inherit",
          stderr: "inherit",
        });
        return await proc.exited;
      } catch {
        return -1;
      }
    },
    readFile: (path) => readFile(path, "utf8"),
    writeFile: async (path, content) => {
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, content, "utf8");
    },
    renameFile: async (from, to) => {
      await mkdir(dirname(to), { recursive: true });
      await rename(from, to);
    },
    removeFile: async (path) => {
      await rm(path, { force: true });
    },
    removeDir: (path) => rm(path, { recursive: true, force: true }),
    removeAfterExit: (path) => {
      try {
        // 每秒试一次，最多 20 次。不用 PowerShell：没有控制台时它启动不了（实测）
        const script = 'for /l %i in (1,1,20) do @if exist "%KITPORT_FILE%" (ping -n 2 127.0.0.1 >nul & del /f /q "%KITPORT_FILE%")';
        Bun.spawn(["cmd", "/d", "/c", script], {
          env: { ...process.env, KITPORT_FILE: path },
          stdin: "ignore",
          stdout: "ignore",
          stderr: "ignore",
          windowsHide: true,
          windowsVerbatimArguments: true,
          detached: true,
        }).unref();
      } catch {
        // 只是在临时文件夹里多留一个文件
      }
    },
    exists: async (path) => {
      try {
        await access(path);
        return true;
      } catch {
        return false;
      }
    },
    readDir: (path) => readdir(path),
    isLink: (path) => lstat(path).then((s) => s.isSymbolicLink(), () => false),
    readRegistryValue,
    writeRegistryDword,
    readUserEnv: async (name) => {
      if (platform !== "windows") return { value: "" };
      const res = await exec("powershell", ["-NoProfile", "-NonInteractive", "-Command", READ_USER_ENV_PS], {
        env: { KITPORT_REG_SUBKEY: "Environment", KITPORT_ENV_NAME: name },
        timeoutMs: 15000,
      });
      if (res.exitCode !== 0) throw new Error(res.stderr.trim() || `读取用户环境变量失败（退出码 ${res.exitCode}）`);
      const data = JSON.parse(res.stdout.trim().replace(/^\uFEFF/, "")) as { value?: string; kind?: string | null };
      const kind = data.kind === "String" || data.kind === "ExpandString" ? data.kind : undefined;
      if (data.kind && !kind) throw new Error(`用户环境变量 ${name} 的类型是 ${data.kind}，kitport 不会改动它`);
      return { value: data.value ?? "", kind };
    },
    writeUserEnv: async (name, value, kind) => {
      if (platform !== "windows") throw new Error("只有 Windows 有用户环境变量注册表");
      const res = await exec("powershell", ["-NoProfile", "-NonInteractive", "-Command", WRITE_USER_ENV_PS], {
        env: { KITPORT_REG_SUBKEY: "Environment", KITPORT_ENV_NAME: name, KITPORT_ENV_VALUE: value, KITPORT_ENV_KIND: kind },
        timeoutMs: 15000,
      });
      if (res.exitCode !== 0) throw new Error(res.stderr.trim() || `写入用户环境变量失败（退出码 ${res.exitCode}）`);
    },
    removeUserEnv: async (name) => {
      if (platform !== "windows") throw new Error("只有 Windows 有用户环境变量注册表");
      const res = await exec("powershell", ["-NoProfile", "-NonInteractive", "-Command", REMOVE_USER_ENV_PS], {
        env: { KITPORT_REG_SUBKEY: "Environment", KITPORT_ENV_NAME: name },
        timeoutMs: 15000,
      });
      if (res.exitCode !== 0) throw new Error(res.stderr.trim() || `删除用户环境变量失败（退出码 ${res.exitCode}）`);
    },
    refreshPath: async () => {
      if (platform === "macos") {
        // Homebrew 装完不会改当前进程的 PATH：把存在的 brew 目录补到前面
        const current = (process.env.PATH ?? "").split(":");
        const brewDirs = ["/opt/homebrew/bin", "/usr/local/bin"].filter((d) => existsSync(d));
        process.env.PATH = mergePathEntries(brewDirs, current, ":");
        return;
      }
      if (platform !== "windows") return;
      const res = await exec("powershell", ["-NoProfile", "-NonInteractive", "-Command", READ_FULL_PATH_PS], {
        timeoutMs: 15000,
      });
      if (res.exitCode !== 0) return; // 刷新失败不影响后续步骤，最坏情况是提示用户打开新终端
      try {
        const data = JSON.parse(res.stdout.trim().replace(/^\uFEFF/, "")) as { machine?: string | null; user?: string | null };
        const fresh = [...(data.machine ?? "").split(";"), ...(data.user ?? "").split(";")];
        const key = Object.keys(process.env).find((k) => k.toLowerCase() === "path") ?? "Path";
        process.env[key] = mergePathEntries(fresh, (process.env[key] ?? "").split(";"), ";");
      } catch {
        // 输出不是 JSON：保持原样
      }
    },
    httpRequest,
  };
}
