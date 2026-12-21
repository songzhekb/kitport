// 系统操作封装层：把运行命令、读写文件、读 Windows 注册表、发 HTTP 请求集中在一层。
// 核心逻辑只通过 Sys 接口访问系统：
//   - 运行时用 createRealSys()（Bun / Node 专有 API 只出现在本文件，方便以后换成 Go）
//   - 测试时用 createFakeSys()，无需真实软件或网络即可测试
import { access, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname } from "node:path";

export type Platform = "windows" | "macos" | "linux";

export interface ExecOptions {
  cwd?: string;
  env?: Record<string, string>;
  timeoutMs?: number;
  stdin?: string;
}

export interface ExecResult {
  /** 进程退出码；命令不存在或超时时为 -1 */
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

export interface Sys {
  readonly platform: Platform;
  readonly homeDir: string;
  readonly tempDir: string;
  /** 读取环境变量（Windows 上不区分大小写） */
  env(name: string): string | undefined;
  /** 运行外部命令；命令不存在或超时不会抛异常，而是通过结果字段标明 */
  exec(command: string, args?: string[], options?: ExecOptions): Promise<ExecResult>;
  readFile(path: string): Promise<string>;
  /** 写入文本文件，父目录不存在时自动创建 */
  writeFile(path: string, content: string): Promise<void>;
  /** 删除文件；文件不存在时不报错 */
  removeFile(path: string): Promise<void>;
  exists(path: string): Promise<boolean>;
  readDir(path: string): Promise<string[]>;
  /** 读取 Windows 注册表单个键值；键/值不存在或非 Windows 时返回 undefined */
  readRegistryValue(keyPath: string, valueName: string): Promise<RegistryValue | undefined>;
  /** 发送 HTTP/HTTPS 请求；超时或网络错误不会抛异常，而是返回 ok: false */
  httpRequest(url: string, options?: HttpOptions): Promise<HttpResponse>;
}

export function detectPlatform(raw: string = process.platform): Platform {
  if (raw === "win32") return "windows";
  if (raw === "darwin") return "macos";
  return "linux";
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

  const exec = async (command: string, args: string[] = [], options: ExecOptions = {}): Promise<ExecResult> => {
    let proc: ReturnType<typeof Bun.spawn>;
    try {
      proc = Bun.spawn([command, ...args], {
        cwd: options.cwd,
        env: options.env ? { ...process.env, ...options.env } : undefined,
        stdin: options.stdin !== undefined ? new TextEncoder().encode(options.stdin) : "ignore",
        stdout: "pipe",
        stderr: "pipe",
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
        for await (const chunk of stream as AsyncIterable<Uint8Array>) sink.text += decoder.decode(chunk, { stream: true });
        sink.text += decoder.decode();
      })().catch(() => {});
    };
    const out = { text: "" };
    const err = { text: "" };
    const finished = Promise.all([collect(proc.stdout, out), collect(proc.stderr, err), proc.exited]).then(
      ([, , exitCode]) => exitCode,
    );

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
    exec,
    readFile: (path) => readFile(path, "utf8"),
    writeFile: async (path, content) => {
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, content, "utf8");
    },
    removeFile: async (path) => {
      await rm(path, { force: true });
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
    readRegistryValue,
    httpRequest,
  };
}
